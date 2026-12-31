import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type {
  BookRecord,
  DeviceInfo,
  LibreraAnnotation,
  LibreraBookmark,
  LibreraProgressEntry,
  LibreraSimpleMeta,
  LibreraTags2Map,
} from '../shared/types';
import {
  atomicWriteJson,
  atomicWriteText,
  normalizeBookKey,
  readJsonSafe,
  sanitizeSegment,
  stripBom,
} from './atomicFs';

export const PROFILE_PREFIX = 'profile.';
export const DEVICE_PREFIX = 'device.';
export const APP_PROGRESS_JSON = 'app-Progress.json';
export const APP_BOOKMARKS_JSON = 'app-Bookmarks.json';
export const APP_ANNOTATIONS_JSON = 'app-Annotations.json';
export const APP_FAVORITE_JSON = 'app-Favorite.json';
export const APP_RECENT_JSON = 'app-Recent.json';
export const APP_EXCLUDE_JSON = 'app-Exclude.json';
export const APP_TAGS_JSON = 'app-Tags.json';
export const APP_TAGS_JSON2 = 'app-Tags2.json';

/** SharedBooks.CLOCK_TOLERANCE: ignore timestamps stamped > 24h in the future. */
export const CLOCK_TOLERANCE_MS = 24 * 60 * 60 * 1000;

export const PROFILE_SYNC_FILES = [
  APP_PROGRESS_JSON,
  APP_BOOKMARKS_JSON,
  APP_ANNOTATIONS_JSON,
  APP_FAVORITE_JSON,
  APP_RECENT_JSON,
  APP_EXCLUDE_JSON,
  APP_TAGS_JSON,
  APP_TAGS_JSON2,
] as const;

export function defaultWindowsDeviceId(): string {
  const host = sanitizeSegment(os.hostname() || 'PC', 'PC');
  return `${DEVICE_PREFIX}Windows_${host}`;
}

export function normalizeDeviceId(deviceId: string): string {
  const trimmed = (deviceId || '').trim();
  if (!trimmed) return defaultWindowsDeviceId();
  const base = trimmed.startsWith(DEVICE_PREFIX) ? trimmed.slice(DEVICE_PREFIX.length) : trimmed;
  return `${DEVICE_PREFIX}${sanitizeSegment(base, 'Windows_PC')}`;
}

export function toSyncBookPath(fileNameOrPath: string): string {
  const base = normalizeBookKey(fileNameOrPath);
  return base ? `Books/${base}` : fileNameOrPath;
}

export function createDefaultProgressEntry(overrides: Partial<LibreraProgressEntry> = {}): LibreraProgressEntry {
  return {
    z: 100,
    sp: false,
    cp: false,
    dp: false,
    dc: false,
    lk: 0,
    x: 0,
    y: 0,
    s: 35,
    d: 0,
    p: 0,
    pt: '',
    cfi: '',
    t: Date.now(),
    ln: '',
    pc: 0,
    rtl: false,
    ...overrides,
  };
}

/**
 * Exact SharedBooks.newestRecord() clock-tolerance merge rule.
 */
export function selectNewestRecord<T extends { t: number }>(records: T[], now = Date.now()): T | null {
  let winner: T | null = null;
  for (const rec of records) {
    if (!rec || typeof rec.t !== 'number' || !Number.isFinite(rec.t)) continue;
    if (rec.t > now + CLOCK_TOLERANCE_MS) continue;
    if (!winner || rec.t >= winner.t) {
      winner = rec;
    }
  }
  return winner;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asProgressEntry(raw: unknown): LibreraProgressEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const num = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
  const bool = (v: unknown, def: boolean) => (typeof v === 'boolean' ? v : def);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

  return {
    z: num(o.z, 100),
    sp: bool(o.sp, false),
    cp: bool(o.cp, false),
    dp: bool(o.dp, false),
    dc: bool(o.dc, false),
    lk: num(o.lk, 0),
    x: num(o.x, 0),
    y: num(o.y, 0),
    s: num(o.s, 35),
    d: num(o.d, 0),
    p: Math.max(0, num(o.p, 0)),
    pt: str(o.pt),
    cfi: str(o.cfi),
    t: num(o.t, 0),
    ln: str(o.ln),
    pc: num(o.pc, 0),
    rtl: bool(o.rtl, false),
  };
}

export class LibreraProfileStore {
  readonly syncRootDir: string;
  readonly profileName: string;
  readonly deviceId: string;
  readonly booksDir: string;
  readonly profileDir: string;
  readonly deviceDir: string;

  constructor(syncRootDir: string, profileName = 'Librera', deviceId = defaultWindowsDeviceId()) {
    this.syncRootDir = path.resolve(syncRootDir);
    this.profileName = sanitizeSegment(profileName || 'Librera', 'Librera');
    this.deviceId = normalizeDeviceId(deviceId);
    this.booksDir = path.join(this.syncRootDir, 'Books');
    this.profileDir = path.join(this.syncRootDir, `${PROFILE_PREFIX}${this.profileName}`);
    this.deviceDir = path.join(this.profileDir, this.deviceId);
  }

  ensureDirs(): void {
    fs.mkdirSync(this.booksDir, { recursive: true });
    fs.mkdirSync(this.deviceDir, { recursive: true });
  }

  deviceFilePath(fileName: string): string {
    return path.join(this.deviceDir, fileName);
  }

  /**
   * Lists every `device.*` directory present under `profile.<profileName>/`.
   */
  getAllDeviceDirs(): Array<{ deviceId: string; dir: string }> {
    if (!fs.existsSync(this.profileDir)) return [];
    const entries = fs.readdirSync(this.profileDir, { withFileTypes: true });
    const dirs: Array<{ deviceId: string; dir: string }> = [];
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith(DEVICE_PREFIX)) {
        dirs.push({ deviceId: entry.name, dir: path.join(this.profileDir, entry.name) });
      }
    }
    dirs.sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    return dirs;
  }

  getAllFiles(fileName: string): Array<{ deviceId: string; filePath: string }> {
    const out: Array<{ deviceId: string; filePath: string }> = [];
    for (const d of this.getAllDeviceDirs()) {
      const candidate = path.join(d.dir, fileName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        out.push({ deviceId: d.deviceId, filePath: candidate });
      }
    }
    return out;
  }

  listDevices(): DeviceInfo[] {
    const dirs = this.getAllDeviceDirs();
    const out: DeviceInfo[] = [];
    for (const { deviceId, dir } of dirs) {
      const files: string[] = [];
      let lastModified = 0;
      for (const name of PROFILE_SYNC_FILES) {
        const fp = path.join(dir, name);
        if (fs.existsSync(fp)) {
          files.push(name);
          const st = fs.statSync(fp);
          if (st.mtimeMs > lastModified) lastModified = st.mtimeMs;
        }
      }
      const progObj = asObject(readJsonSafe<unknown>(path.join(dir, APP_PROGRESS_JSON), {}));
      const bmObj = asObject(readJsonSafe<unknown>(path.join(dir, APP_BOOKMARKS_JSON), {}));
      const annObj = asObject(readJsonSafe<unknown>(path.join(dir, APP_ANNOTATIONS_JSON), {}));
      const favArr = readJsonSafe<unknown[]>(path.join(dir, APP_FAVORITE_JSON), []);
      const tagsObj = asObject(readJsonSafe<unknown>(path.join(dir, APP_TAGS_JSON2), {}));

      out.push({
        deviceId,
        displayName: deviceId.slice(DEVICE_PREFIX.length).replace(/_/g, ' '),
        isCurrentDevice: deviceId === this.deviceId,
        files,
        progressCount: Object.keys(progObj).length,
        bookmarkCount: Object.keys(bmObj).length,
        annotationCount: Object.keys(annObj).length,
        favoriteCount: Array.isArray(favArr) ? favArr.length : 0,
        tagCount: Object.keys(tagsObj).length,
        lastModified,
      });
    }
    return out;
  }

  // ---- Progress (`app-Progress.json`) ----

  loadMergedProgress(now = Date.now()): Map<string, LibreraProgressEntry> {
    const grouped = new Map<string, LibreraProgressEntry[]>();
    const ours = new Map<string, LibreraProgressEntry>();

    for (const { deviceId, filePath } of this.getAllFiles(APP_PROGRESS_JSON)) {
      const raw = asObject(readJsonSafe<unknown>(filePath, {}));
      for (const [key, val] of Object.entries(raw)) {
        const normKey = normalizeBookKey(key);
        const entry = asProgressEntry(val);
        if (!normKey || !entry) continue;
        const arr = grouped.get(normKey) ?? [];
        arr.push(entry);
        grouped.set(normKey, arr);
        if (deviceId === this.deviceId) {
          ours.set(normKey, entry);
        }
      }
    }

    const merged = new Map<string, LibreraProgressEntry>();
    for (const [bookKey, entries] of grouped.entries()) {
      const winner = selectNewestRecord(entries, now) ?? entries[0];
      const localEntry = ours.get(bookKey);
      if (localEntry && winner) {
        merged.set(bookKey, {
          ...localEntry,
          p: winner.p,
          pt: winner.pt ?? localEntry.pt,
          cfi: winner.cfi ?? localEntry.cfi,
          t: Math.max(winner.t, localEntry.t <= now + CLOCK_TOLERANCE_MS ? localEntry.t : 0),
        });
      } else if (winner) {
        merged.set(bookKey, winner);
      }
    }
    return merged;
  }

  saveProgress(fileNameOrPath: string, patch: Partial<LibreraProgressEntry>): LibreraProgressEntry {
    this.ensureDirs();
    const key = normalizeBookKey(fileNameOrPath);
    if (!key) throw new Error('Cannot save progress for empty book key');

    const fp = this.deviceFilePath(APP_PROGRESS_JSON);
    const current = asObject(readJsonSafe<unknown>(fp, {}));
    const existing = asProgressEntry(current[key]) ?? createDefaultProgressEntry();
    const next: LibreraProgressEntry = {
      ...existing,
      ...patch,
      p:
        patch.p !== undefined
          ? patch.p < 0
            ? 0
            : patch.p > 1 && patch.p <= 1.0001
              ? 1
              : patch.p
          : existing.p,
      t: patch.t ?? Date.now(),
    };
    current[key] = next;
    atomicWriteJson(fp, current);
    return next;
  }

  // ---- Bookmarks (`app-Bookmarks.json`) ----

  loadMergedBookmarks(): LibreraBookmark[] {
    const seen = new Set<string>();
    const result: LibreraBookmark[] = [];

    for (const { deviceId, filePath } of this.getAllFiles(APP_BOOKMARKS_JSON)) {
      const raw = asObject(readJsonSafe<unknown>(filePath, {}));
      for (const [, val] of Object.entries(raw)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const o = val as Record<string, unknown>;
        const bPath = typeof o.path === 'string' ? o.path : '';
        const text = typeof o.text === 'string' ? o.text : '';
        const p = typeof o.p === 'number' && Number.isFinite(o.p) ? o.p : 0;
        const t = typeof o.t === 'number' && Number.isFinite(o.t) ? o.t : 0;
        if (!bPath && !text) continue;
        const identity = `${normalizeBookKey(bPath)}|${t}|${text}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        result.push({
          path: bPath,
          text,
          pt: typeof o.pt === 'string' ? o.pt : undefined,
          p,
          t,
          isF: Boolean(o.isF),
          deviceId,
          sourceFile: filePath,
        });
      }
    }

    result.sort((a, b) => b.t - a.t);
    return result;
  }

  addBookmark(input: {
    bookPathOrName: string;
    text: string;
    p: number;
    pt?: string;
    isF?: boolean;
    t?: number;
  }): LibreraBookmark {
    this.ensureDirs();
    const fp = this.deviceFilePath(APP_BOOKMARKS_JSON);
    const current = asObject(readJsonSafe<unknown>(fp, {}));
    let ts = input.t ?? Date.now();
    const targetName = normalizeBookKey(input.bookPathOrName);
    while (current[String(ts)]) {
      const existing = asObject(current[String(ts)]);
      if (normalizeBookKey(String(existing.path ?? '')) === targetName && String(existing.text ?? '') === input.text) {
        break;
      }
      ts += 1;
    }

    const stored: LibreraBookmark = {
      path: toSyncBookPath(input.bookPathOrName),
      text: input.text,
      pt: input.pt ?? '',
      p: input.p,
      t: ts,
      isF: Boolean(input.isF),
    };
    current[String(ts)] = stored;
    atomicWriteJson(fp, current);
    return { ...stored, deviceId: this.deviceId, sourceFile: fp };
  }

  /** Mirrors BookmarksData.removeEverywhere() so deleted marks do not resurrect from sibling devices. */
  removeBookmark(t: number, bookPathOrName: string): number {
    const key = String(t);
    const targetBook = normalizeBookKey(bookPathOrName);
    let removed = 0;

    for (const { filePath } of this.getAllFiles(APP_BOOKMARKS_JSON)) {
      const current = asObject(readJsonSafe<unknown>(filePath, {}));
      const mark = current[key];
      if (!mark || typeof mark !== 'object' || Array.isArray(mark)) continue;
      const markBook = normalizeBookKey(String((mark as Record<string, unknown>).path ?? ''));
      if (targetBook && markBook && markBook !== targetBook) continue;
      delete current[key];
      atomicWriteJson(filePath, current);
      removed += 1;
    }
    return removed;
  }

  // ---- Annotations (`app-Annotations.json`) ----

  loadMergedAnnotations(): LibreraAnnotation[] {
    const seen = new Set<string>();
    const result: LibreraAnnotation[] = [];

    for (const { deviceId, filePath } of this.getAllFiles(APP_ANNOTATIONS_JSON)) {
      const raw = asObject(readJsonSafe<unknown>(filePath, {}));
      for (const [, val] of Object.entries(raw)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const o = val as Record<string, unknown>;
        const aPath = typeof o.path === 'string' ? o.path : '';
        const t = typeof o.t === 'number' && Number.isFinite(o.t) ? o.t : 0;
        const id = `${normalizeBookKey(aPath)}|${t}`;
        if (seen.has(id)) continue;
        seen.add(id);
        result.push({
          path: aPath,
          t,
          type: typeof o.type === 'number' ? o.type : 0,
          color: typeof o.color === 'string' ? o.color : '#FFFF00',
          text: typeof o.text === 'string' ? o.text : '',
          page: typeof o.page === 'number' ? o.page : 0,
          p: typeof o.p === 'number' && Number.isFinite(o.p) ? o.p : 0,
          rects: typeof o.rects === 'string' ? o.rects : '',
          cfi: typeof o.cfi === 'string' ? o.cfi : '',
          pt: typeof o.pt === 'string' ? o.pt : '',
          deviceId,
          sourceFile: filePath,
        });
      }
    }

    result.sort((a, b) => b.t - a.t);
    return result;
  }

  addAnnotation(input: {
    bookPathOrName: string;
    type?: number;
    color?: string;
    text: string;
    page?: number;
    p: number;
    rects?: string;
    cfi?: string;
    pt?: string;
    t?: number;
  }): LibreraAnnotation {
    this.ensureDirs();
    const fp = this.deviceFilePath(APP_ANNOTATIONS_JSON);
    const current = asObject(readJsonSafe<unknown>(fp, {}));
    let ts = input.t ?? Date.now();
    const targetBook = normalizeBookKey(input.bookPathOrName);
    while (current[String(ts)]) {
      const existing = asObject(current[String(ts)]);
      if (normalizeBookKey(String(existing.path ?? '')) !== targetBook) {
        ts += 1;
        continue;
      }
      break;
    }

    const stored: LibreraAnnotation = {
      path: toSyncBookPath(input.bookPathOrName),
      t: ts,
      type: input.type ?? 0,
      color: input.color ?? '#FFFBEB',
      text: input.text,
      page: input.page ?? 0,
      p: input.p,
      rects: input.rects ?? '',
      cfi: input.cfi ?? '',
      pt: input.pt ?? '',
    };
    current[String(ts)] = stored;
    atomicWriteJson(fp, current);
    return { ...stored, deviceId: this.deviceId, sourceFile: fp };
  }

  removeAnnotation(t: number, bookPathOrName: string): number {
    const key = String(t);
    const targetBook = normalizeBookKey(bookPathOrName);
    let removed = 0;

    for (const { filePath } of this.getAllFiles(APP_ANNOTATIONS_JSON)) {
      const current = asObject(readJsonSafe<unknown>(filePath, {}));
      const mark = current[key];
      if (!mark || typeof mark !== 'object' || Array.isArray(mark)) continue;
      const markBook = normalizeBookKey(String((mark as Record<string, unknown>).path ?? ''));
      if (targetBook && markBook && markBook !== targetBook) continue;
      delete current[key];
      atomicWriteJson(filePath, current);
      removed += 1;
    }
    return removed;
  }

  // ---- SimpleMeta Lists (`app-Favorite.json`, `app-Recent.json`, `app-Exclude.json`) ----

  private loadSimpleMetaMerged(fileName: string): Map<string, LibreraSimpleMeta> {
    const map = new Map<string, LibreraSimpleMeta>();
    for (const { filePath } of this.getAllFiles(fileName)) {
      const arr = readJsonSafe<unknown[]>(filePath, []);
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const o = item as Record<string, unknown>;
        const rawPath = typeof o.path === 'string' ? o.path : '';
        const key = normalizeBookKey(rawPath);
        if (!key) continue;
        const time = typeof o.time === 'number' && Number.isFinite(o.time) ? o.time : 0;
        const prev = map.get(key);
        if (!prev || time >= prev.time) {
          map.set(key, {
            name: typeof o.name === 'string' ? o.name : undefined,
            path: rawPath,
            time,
          });
        }
      }
    }
    return map;
  }

  private setSimpleMetaEntry(fileName: string, bookPathOrName: string, present: boolean, time = Date.now()): void {
    this.ensureDirs();
    const key = normalizeBookKey(bookPathOrName);
    if (!key) return;

    if (present) {
      const fp = this.deviceFilePath(fileName);
      const arr = readJsonSafe<LibreraSimpleMeta[]>(fp, []);
      const filtered = (Array.isArray(arr) ? arr : []).filter((item) => normalizeBookKey(item?.path ?? '') !== key);
      filtered.unshift({ path: toSyncBookPath(bookPathOrName), time });
      atomicWriteJson(fp, filtered);
    } else {
      for (const { filePath } of this.getAllFiles(fileName)) {
        const arr = readJsonSafe<LibreraSimpleMeta[]>(filePath, []);
        if (!Array.isArray(arr)) continue;
        const next = arr.filter((item) => normalizeBookKey(item?.path ?? '') !== key);
        if (next.length !== arr.length) {
          atomicWriteJson(filePath, next);
        }
      }
    }
  }

  loadMergedFavorites(): Map<string, LibreraSimpleMeta> {
    return this.loadSimpleMetaMerged(APP_FAVORITE_JSON);
  }

  setFavorite(bookPathOrName: string, favorite: boolean): void {
    this.setSimpleMetaEntry(APP_FAVORITE_JSON, bookPathOrName, favorite);
  }

  loadMergedRecent(): Map<string, LibreraSimpleMeta> {
    return this.loadSimpleMetaMerged(APP_RECENT_JSON);
  }

  touchRecent(bookPathOrName: string, time = Date.now()): void {
    this.setSimpleMetaEntry(APP_RECENT_JSON, bookPathOrName, true, time);
  }

  loadMergedExcluded(): Map<string, LibreraSimpleMeta> {
    return this.loadSimpleMetaMerged(APP_EXCLUDE_JSON);
  }

  setExcluded(bookPathOrName: string, excluded: boolean): void {
    this.setSimpleMetaEntry(APP_EXCLUDE_JSON, bookPathOrName, excluded);
  }

  // ---- Tags (`app-Tags2.json` + legacy `app-Tags.json`) ----

  loadMergedTags(): { allTags: string[]; bookToTags: Map<string, string[]>; rawMap: LibreraTags2Map } {
    const tagToBooks = new Map<string, Set<string>>();

    // 1. Legacy app-Tags.json: { "<path>": "tag1,tag2" }
    for (const { filePath } of this.getAllFiles(APP_TAGS_JSON)) {
      const legacy = asObject(readJsonSafe<unknown>(filePath, {}));
      for (const [bookPath, line] of Object.entries(legacy)) {
        if (typeof line !== 'string' || !line.trim()) continue;
        const key = normalizeBookKey(bookPath);
        if (!key) continue;
        for (const t of line.split(',')) {
          const tag = t.trim();
          if (!tag) continue;
          const set = tagToBooks.get(tag) ?? new Set<string>();
          set.add(key);
          tagToBooks.set(tag, set);
        }
      }
    }

    // 2. Modern app-Tags2.json: { "<tag>": ["path1", "path2"] }
    for (const { filePath } of this.getAllFiles(APP_TAGS_JSON2)) {
      const obj = asObject(readJsonSafe<unknown>(filePath, {}));
      for (const [tag, list] of Object.entries(obj)) {
        if (!tag.trim()) continue;
        const set = tagToBooks.get(tag) ?? new Set<string>();
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item === 'string') {
              const key = normalizeBookKey(item);
              if (key) set.add(key);
            }
          }
        }
        tagToBooks.set(tag, set);
      }
    }

    const allTags = Array.from(tagToBooks.keys()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
    const bookToTags = new Map<string, string[]>();
    const rawMap: LibreraTags2Map = {};
    for (const tag of allTags) {
      const books = Array.from(tagToBooks.get(tag) ?? []);
      rawMap[tag] = books.map((b) => toSyncBookPath(b));
      for (const b of books) {
        const arr = bookToTags.get(b) ?? [];
        arr.push(tag);
        bookToTags.set(b, arr);
      }
    }
    return { allTags, bookToTags, rawMap };
  }

  createTag(tag: string): void {
    const clean = tag.trim();
    if (!clean) return;
    this.ensureDirs();
    const fp = this.deviceFilePath(APP_TAGS_JSON2);
    const obj = asObject(readJsonSafe<unknown>(fp, {}));
    if (!Array.isArray(obj[clean])) {
      obj[clean] = [];
      atomicWriteJson(fp, obj);
    }
  }

  deleteTag(tag: string): void {
    for (const { filePath } of this.getAllFiles(APP_TAGS_JSON2)) {
      const obj = asObject(readJsonSafe<unknown>(filePath, {}));
      if (tag in obj) {
        delete obj[tag];
        atomicWriteJson(filePath, obj);
      }
    }
  }

  setBookTags(bookPathOrName: string, tags: string[]): void {
    this.ensureDirs();
    const key = normalizeBookKey(bookPathOrName);
    if (!key) return;
    const desired = new Set(tags.map((t) => t.trim()).filter(Boolean));
    const syncPath = toSyncBookPath(bookPathOrName);

    const fp = this.deviceFilePath(APP_TAGS_JSON2);
    const obj = asObject(readJsonSafe<unknown>(fp, {}));

    // Ensure every desired tag exists in our device file
    for (const tag of desired) {
      if (!Array.isArray(obj[tag])) obj[tag] = [];
    }

    for (const [tag, list] of Object.entries(obj)) {
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((p) => typeof p === 'string' && normalizeBookKey(p) !== key);
      if (desired.has(tag)) {
        filtered.push(syncPath);
      }
      obj[tag] = filtered;
    }
    atomicWriteJson(fp, obj);

    // Also remove from sibling device files for any tag that was explicitly unchecked
    for (const { filePath } of this.getAllFiles(APP_TAGS_JSON2)) {
      if (filePath === fp) continue;
      const sib = asObject(readJsonSafe<unknown>(filePath, {}));
      let dirty = false;
      for (const [tag, list] of Object.entries(sib)) {
        if (!Array.isArray(list) || desired.has(tag)) continue;
        const filtered = list.filter((p) => typeof p === 'string' && normalizeBookKey(p) !== key);
        if (filtered.length !== list.length) {
          sib[tag] = filtered;
          dirty = true;
        }
      }
      if (dirty) atomicWriteJson(filePath, sib);
    }
  }
}

// ---- `.anymd` YAML Sidecar Serialization (unknown-key preserving, zero SQLite) ----

function yamlQuote(value: string): string {
  if (/^[a-zA-Z0-9._:/-]+$/.test(value) && value !== 'true' && value !== 'false' && value !== 'null') {
    return value;
  }
  return JSON.stringify(value);
}

export function parseYamlFrontmatter(content: string): { frontmatter: Record<string, string>; body: string } {
  const clean = stripBom(content);
  if (!clean.startsWith('---\n') && !clean.startsWith('---\r\n')) {
    return { frontmatter: {}, body: clean };
  }
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: clean };

  const fm: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    fm[key] = rawVal;
  }
  return { frontmatter: fm, body: match[2] };
}

export function exportAnymdSidecar(
  book: BookRecord,
  bookmarks: LibreraBookmark[],
  annotations: LibreraAnnotation[],
  targetSidecarPath?: string
): string {
  const sidecarPath =
    targetSidecarPath ??
    (book.primaryLocalPath ? `${book.primaryLocalPath}.anymd` : path.join(process.cwd(), `${book.primaryFileName}.anymd`));

  // Preserve unknown keys & custom user body notes if sidecar already exists.
  let existingKeys: Record<string, string> = {};
  let existingBody = '';
  if (fs.existsSync(sidecarPath)) {
    const parsed = parseYamlFrontmatter(fs.readFileSync(sidecarPath, 'utf8'));
    existingKeys = parsed.frontmatter;
    existingBody = parsed.body.trim();
  }

  const managedKeys: Record<string, string> = {
    type: 'ebook_asset',
    asset_stem: yamlQuote(book.assetStem),
    title: yamlQuote(book.title),
    author: yamlQuote(book.author),
    series: yamlQuote(book.series),
    language: yamlQuote(book.language),
    publisher: yamlQuote(book.publisher),
    year: yamlQuote(book.publishedYear),
    isbn: yamlQuote(book.isbn),
    format: yamlQuote(book.ext),
    file: yamlQuote(book.primaryFileName),
    sync_state: yamlQuote(book.syncState),
    progress: String(Number(book.progress.toFixed(4))),
    progress_time: String(book.progressTime),
    progress_cfi: yamlQuote(book.progressCfi ?? ''),
    favorite: String(book.isFavorite),
    tags: `[${book.tags.map((t) => yamlQuote(t)).join(', ')}]`,
    renditions_count: String(book.renditions.length),
    updated_at: yamlQuote(new Date().toISOString()),
  };

  const lines: string[] = ['---'];
  for (const [k, v] of Object.entries(managedKeys)) {
    lines.push(`${k}: ${v}`);
  }
  for (const [k, v] of Object.entries(existingKeys)) {
    if (!(k in managedKeys)) {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push('---', '');

  const sections: string[] = [];
  sections.push(`# ${book.title}${book.author ? ` — ${book.author}` : ''}`);
  sections.push(`- Renditions: ${book.renditions.map((r) => `\`${r.ext.toUpperCase()}\` (${r.fileName})`).join(', ')}`);

  if (bookmarks.length > 0) {
    sections.push('', '## Bookmarks');
    for (const bm of bookmarks) {
      sections.push(`- **${Math.round(bm.p * 100)}%** — ${bm.text.replace(/\r?\n/g, ' ')}`);
    }
  }
  if (annotations.length > 0) {
    sections.push('', '## Highlights & Notes');
    for (const ann of annotations) {
      const label = ann.type === 1 ? 'Underline' : ann.type === 2 ? 'Strikeout' : 'Highlight';
      sections.push(`- [${label} ${Math.round(ann.p * 100)}%] "${ann.text.replace(/\r?\n/g, ' ')}"`);
    }
  }

  const marker = '<!-- USER_NOTES -->';
  let userNotes = '';
  const idx = existingBody.indexOf(marker);
  if (idx >= 0) {
    userNotes = existingBody.slice(idx + marker.length).trim();
  }
  sections.push('', marker, userNotes || '_Add personal reading notes below this marker._', '');

  atomicWriteText(sidecarPath, lines.join('\n') + sections.join('\n'));
  return sidecarPath;
}
