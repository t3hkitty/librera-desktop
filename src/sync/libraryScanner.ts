import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import type {
  BookExtension,
  BookMetadataOverride,
  BookRecord,
  BookRendition,
  RenditionRole,
  WebDavEntry,
} from '../shared/types';
import {
  atomicWriteJson,
  computeAssetStem,
  normalizeBookKey,
  readJsonSafe,
  sha256Buffer,
  stripBom,
} from './atomicFs';
import { LibreraProfileStore, parseYamlFrontmatter } from './libreraSchema';

export const SUPPORTED_EXTENSIONS = new Set<BookExtension>([
  'epub',
  'pdf',
  'mobi',
  'azw3',
  'azw',
  'kf8',
  'fb2',
  'cbz',
  'txt',
  'md',
]);

const EXT_PRIORITY: Record<BookExtension, number> = {
  epub: 1,
  pdf: 2,
  azw3: 3,
  mobi: 4,
  kf8: 5,
  azw: 6,
  fb2: 7,
  cbz: 8,
  md: 9,
  txt: 10,
};

const LIBRARY_INDEX_FILE = 'library-index.json';
const METADATA_OVERRIDES_FILE = 'metadata-overrides.json';

function getBookExtension(fileName: string): BookExtension | null {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx < 0) return null;
  const ext = fileName.slice(dotIdx + 1).toLowerCase() as BookExtension;
  return SUPPORTED_EXTENSIONS.has(ext) ? ext : null;
}

function classifyRenditionRole(ext: BookExtension, fileName: string): RenditionRole {
  const lower = fileName.toLowerCase();
  if (ext === 'md' || ext === 'epub') return 'sister_rendition';
  if (ext === 'pdf' && (lower.includes('_print') || lower.includes('_300dpi'))) return 'print_export';
  return 'ebook_primary';
}

function decodeXml(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseFilenameFallback(fileName: string): { title: string; author: string } {
  const dotIdx = fileName.lastIndexOf('.');
  const base = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const clean = base.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  const parts = clean.split(' - ');
  if (parts.length >= 2) {
    return { author: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  }
  return { title: clean || fileName, author: '' };
}

interface ExtractedMeta {
  title?: string;
  author?: string;
  series?: string;
  seriesIndex?: number | null;
  genre?: string;
  language?: string;
  publisher?: string;
  publishedYear?: string;
  isbn?: string;
  description?: string;
  coverPath?: string | null;
}

function extractEpubMeta(filePath: string, coversDir: string): ExtractedMeta {
  const out: ExtractedMeta = {};
  try {
    const buf = fs.readFileSync(filePath);
    const files = unzipSync(new Uint8Array(buf), {
      filter: (f) => {
        const lower = f.name.toLowerCase();
        return (
          lower === 'meta-inf/container.xml' ||
          lower.endsWith('.opf') ||
          /(cover|folder).*\.(jpe?g|png|webp)$/i.test(lower)
        );
      },
    });

    const getText = (key: string) => {
      const data = files[key];
      return data ? new TextDecoder('utf-8').decode(data) : null;
    };

    let opfPath: string | null = null;
    const containerKey = Object.keys(files).find((k) => k.toLowerCase() === 'meta-inf/container.xml');
    if (containerKey) {
      const containerXml = getText(containerKey) ?? '';
      const m = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      if (m) opfPath = m[1];
    }

    const opfKey =
      (opfPath && Object.keys(files).find((k) => k.toLowerCase() === opfPath!.toLowerCase())) ||
      Object.keys(files).find((k) => k.toLowerCase().endsWith('.opf'));

    if (opfKey) {
      const opf = getText(opfKey) ?? '';
      const tag = (name: string) => {
        const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${name}>`, 'i');
        const m = re.exec(opf);
        return m ? decodeXml(m[1]) : undefined;
      };
      out.title = tag('title');
      out.author = tag('creator');
      out.language = tag('language');
      out.publisher = tag('publisher');
      out.genre = tag('subject');
      out.description = tag('description');
      const dateStr = tag('date');
      if (dateStr) {
        const ym = dateStr.match(/\b(\d{4})\b/);
        if (ym) out.publishedYear = ym[1];
      }
      const idMatch = opf.match(/<(?:dc:)?identifier[^>]*>([^<]*(?:97[89][-\d]{10,}|[\dX-]{10,})[^<]*)<\/(?:dc:)?identifier>/i);
      if (idMatch) out.isbn = decodeXml(idMatch[1]);

      const seriesMeta =
        opf.match(/name\s*=\s*["']calibre:series["'][^>]*content\s*=\s*["']([^"']+)["']/i) ??
        opf.match(/property\s*=\s*["']belongs-to-collection["'][^>]*>([^<]+)</i);
      if (seriesMeta) out.series = decodeXml(seriesMeta[1]);

      const idxMeta =
        opf.match(/name\s*=\s*["']calibre:series_index["'][^>]*content\s*=\s*["']([^"']+)["']/i) ??
        opf.match(/property\s*=\s*["']group-position["'][^>]*>([^<]+)</i);
      if (idxMeta) {
        const n = Number.parseFloat(idxMeta[1]);
        if (Number.isFinite(n)) out.seriesIndex = n;
      }

      // Extract cover image if matched by manifest href
      let coverHref: string | null = null;
      const coverIdMatch = opf.match(/name\s*=\s*["']cover["'][^>]*content\s*=\s*["']([^"']+)["']/i);
      if (coverIdMatch) {
        const itemRe = new RegExp(`<item[^>]*id\\s*=\\s*["']${coverIdMatch[1]}["'][^>]*>`, 'i');
        const itemTag = itemRe.exec(opf)?.[0];
        const hrefM = itemTag?.match(/href\s*=\s*["']([^"']+)["']/i);
        if (hrefM) coverHref = hrefM[1];
      }
      if (!coverHref) {
        const propCover = opf.match(/<item[^>]*properties\s*=\s*["'][^"']*cover-image[^"']*["'][^>]*href\s*=\s*["']([^"']+)["']/i);
        if (propCover) coverHref = propCover[1];
      }

      let coverKey: string | undefined;
      if (coverHref) {
        const opfDir = opfKey.includes('/') ? opfKey.slice(0, opfKey.lastIndexOf('/') + 1) : '';
        const target = (opfDir + decodeURIComponent(coverHref)).toLowerCase();
        coverKey = Object.keys(files).find((k) => k.toLowerCase() === target);
        if (!coverKey) {
          const base = coverHref.split('/').pop()?.toLowerCase();
          if (base) coverKey = Object.keys(files).find((k) => k.toLowerCase().endsWith('/' + base) || k.toLowerCase() === base);
        }
      }
      if (!coverKey) {
        coverKey = Object.keys(files).find((k) => /(cover|folder)\.(jpe?g|png|webp)$/i.test(k));
      }
      if (coverKey) {
        const imgBytes = files[coverKey];
        if (imgBytes && imgBytes.length > 0 && imgBytes.length < 4 * 1024 * 1024) {
          const ext = path.extname(coverKey).toLowerCase() || '.jpg';
          fs.mkdirSync(coversDir, { recursive: true });
          const coverFile = path.join(coversDir, `${sha256Buffer(imgBytes).slice(0, 16)}${ext}`);
          if (!fs.existsSync(coverFile)) {
            fs.writeFileSync(coverFile, imgBytes);
          }
          out.coverPath = coverFile;
        }
      }
    }
  } catch {
    // Fallback cleanly to filename parsing on corrupt/non-standard zip
  }
  return out;
}

function extractFb2Meta(filePath: string): ExtractedMeta {
  const out: ExtractedMeta = {};
  try {
    const raw = stripBom(fs.readFileSync(filePath, 'utf8').slice(0, 20_000));
    const tag = (name: string) => {
      const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(raw);
      return m ? decodeXml(m[1]) : undefined;
    };
    out.title = tag('book-title');
    const first = tag('first-name') ?? '';
    const last = tag('last-name') ?? '';
    const author = `${first} ${last}`.trim();
    if (author) out.author = author;
    out.genre = tag('genre');
    out.language = tag('lang');
    out.publisher = tag('publisher');
    out.description = tag('annotation');
    const seq = raw.match(/<sequence[^>]*name\s*=\s*["']([^"']+)["'](?:[^>]*number\s*=\s*["']([^"']+)["'])?/i);
    if (seq) {
      out.series = decodeXml(seq[1]);
      if (seq[2]) {
        const n = Number.parseFloat(seq[2]);
        if (Number.isFinite(n)) out.seriesIndex = n;
      }
    }
  } catch {
    // Ignore parse errors
  }
  return out;
}

function extractMarkdownMeta(filePath: string): ExtractedMeta {
  const out: ExtractedMeta = {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8').slice(0, 8192);
    const { frontmatter, body } = parseYamlFrontmatter(raw);
    const unquote = (s?: string) => (s ? s.replace(/^["']|["']$/g, '').trim() : undefined);
    out.title = unquote(frontmatter.title);
    out.author = unquote(frontmatter.author);
    out.series = unquote(frontmatter.series);
    out.language = unquote(frontmatter.language);
    out.publisher = unquote(frontmatter.publisher);
    out.publishedYear = unquote(frontmatter.year);
    if (!out.title) {
      const h1 = body.match(/^#\s+(.+)$/m);
      if (h1) out.title = h1[1].trim();
    }
  } catch {
    // Ignore read errors
  }
  return out;
}

export function loadMetadataOverrides(userDataDir: string): Record<string, BookMetadataOverride> {
  return readJsonSafe<Record<string, BookMetadataOverride>>(
    path.join(userDataDir, METADATA_OVERRIDES_FILE),
    {}
  );
}

export function saveMetadataOverride(
  userDataDir: string,
  assetStem: string,
  patch: BookMetadataOverride
): Record<string, BookMetadataOverride> {
  const fp = path.join(userDataDir, METADATA_OVERRIDES_FILE);
  const current = loadMetadataOverrides(userDataDir);
  current[assetStem] = { ...(current[assetStem] ?? {}), ...patch };
  atomicWriteJson(fp, current);
  return current;
}

export function loadLibraryIndexCache(userDataDir: string): BookRecord[] {
  return readJsonSafe<BookRecord[]>(path.join(userDataDir, LIBRARY_INDEX_FILE), []);
}

export function saveLibraryIndexCache(userDataDir: string, books: BookRecord[]): void {
  atomicWriteJson(path.join(userDataDir, LIBRARY_INDEX_FILE), books);
}

interface RawFileEntry {
  ext: BookExtension;
  fileName: string;
  localPath: string | null;
  remoteRelPath: string | null;
  size: number;
  modified: number;
  isLocal: boolean;
  isRemote: boolean;
}

function walkLocalBooks(dir: string, out: RawFileEntry[]): void {
  if (!dir || !fs.existsSync(dir)) return;
  const skipNames = new Set(['node_modules', '.git', '.vaultr', 'profile.Librera']);
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('profile.')) continue;
      if (entry.isDirectory()) {
        if (!skipNames.has(entry.name)) stack.push(path.join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = getBookExtension(entry.name);
      if (!ext) continue;
      const fullPath = path.join(current, entry.name);
      try {
        const st = fs.statSync(fullPath);
        out.push({
          ext,
          fileName: entry.name,
          localPath: fullPath,
          remoteRelPath: null,
          size: st.size,
          modified: st.mtimeMs,
          isLocal: true,
          isRemote: false,
        });
      } catch {
        // Skip unreadable file
      }
    }
  }
}

export interface ScanLibraryOptions {
  store: LibreraProfileStore;
  watchedFolders: string[];
  remoteEntries: WebDavEntry[];
  userDataDir: string;
  extractMetadata?: boolean;
}

/**
 * Builds the unified Librera library index from local folders + `<syncRoot>/Books/` +
 * cached remote WebDAV catalog entries, applying Pillar V stem-grouped rendition merging
 * and live Librera Android profile state (zero blocking network calls!).
 */
export function scanLibrary(opts: ScanLibraryOptions): BookRecord[] {
  const coversDir = path.join(opts.userDataDir, 'covers');
  const overrides = loadMetadataOverrides(opts.userDataDir);

  const rawFiles: RawFileEntry[] = [];
  const foldersToScan = Array.from(new Set([opts.store.booksDir, ...opts.watchedFolders.filter(Boolean)]));
  for (const folder of foldersToScan) {
    walkLocalBooks(folder, rawFiles);
  }

  // Merge local files by normalized filename first (to avoid duplicates if watchedFolders overlaps Books/)
  const byFileName = new Map<string, RawFileEntry>();
  for (const rf of rawFiles) {
    const key = normalizeBookKey(rf.fileName).toLowerCase();
    const prev = byFileName.get(key);
    if (!prev) {
      byFileName.set(key, rf);
    } else if (rf.localPath?.startsWith(opts.store.booksDir) && !prev.localPath?.startsWith(opts.store.booksDir)) {
      byFileName.set(key, rf);
    }
  }

  // Merge cached remote WebDAV book entries
  for (const re of opts.remoteEntries) {
    if (re.isFolder) continue;
    const ext = getBookExtension(re.name);
    if (!ext) continue;
    const key = normalizeBookKey(re.name).toLowerCase();
    const prev = byFileName.get(key);
    if (prev) {
      prev.isRemote = true;
      prev.remoteRelPath = re.path;
      if (!prev.size && re.size) prev.size = re.size;
    } else {
      byFileName.set(key, {
        ext,
        fileName: re.name,
        localPath: null,
        remoteRelPath: re.path,
        size: re.size,
        modified: re.modified,
        isLocal: false,
        isRemote: true,
      });
    }
  }

  // Group into Pillar V asset stems (same stem + different extensions => one card with format pills!)
  const stemGroups = new Map<string, RawFileEntry[]>();
  for (const entry of byFileName.values()) {
    const stem = computeAssetStem(entry.fileName);
    const list = stemGroups.get(stem) ?? [];
    list.push(entry);
    stemGroups.set(stem, list);
  }

  // Load merged Librera profile state across ALL devices (`device.*`)
  const progressMap = opts.store.loadMergedProgress();
  const favMap = opts.store.loadMergedFavorites();
  const recentMap = opts.store.loadMergedRecent();
  const exclMap = opts.store.loadMergedExcluded();
  const { bookToTags } = opts.store.loadMergedTags();
  const bookmarks = opts.store.loadMergedBookmarks();
  const annotations = opts.store.loadMergedAnnotations();

  const bmCountByBook = new Map<string, number>();
  for (const bm of bookmarks) {
    const k = normalizeBookKey(bm.path).toLowerCase();
    bmCountByBook.set(k, (bmCountByBook.get(k) ?? 0) + 1);
  }
  const annCountByBook = new Map<string, number>();
  for (const ann of annotations) {
    const k = normalizeBookKey(ann.path).toLowerCase();
    annCountByBook.set(k, (annCountByBook.get(k) ?? 0) + 1);
  }

  const cachedPrev = new Map<string, BookRecord>();
  for (const b of loadLibraryIndexCache(opts.userDataDir)) {
    cachedPrev.set(b.assetStem, b);
  }

  const books: BookRecord[] = [];
  for (const [assetStem, group] of stemGroups.entries()) {
    group.sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return (EXT_PRIORITY[a.ext] ?? 99) - (EXT_PRIORITY[b.ext] ?? 99);
    });
    const primary = group[0];

    const renditions: BookRendition[] = group.map((g) => ({
      ext: g.ext,
      role: classifyRenditionRole(g.ext, g.fileName),
      fileName: g.fileName,
      localPath: g.localPath,
      remoteRelPath: g.remoteRelPath,
      size: g.size,
      modified: g.modified,
      isLocal: g.isLocal,
      isRemote: g.isRemote,
    }));

    // Reuse cached metadata if unchanged to keep rescans snappy
    const prevRec = cachedPrev.get(assetStem);
    let extracted: ExtractedMeta = {};
    const shouldExtract =
      opts.extractMetadata !== false &&
      primary.localPath &&
      (!prevRec || prevRec.modified !== primary.modified || prevRec.size !== primary.size || !prevRec.title);

    if (shouldExtract && primary.localPath) {
      if (primary.ext === 'epub') extracted = extractEpubMeta(primary.localPath, coversDir);
      else if (primary.ext === 'fb2') extracted = extractFb2Meta(primary.localPath);
      else if (primary.ext === 'md') extracted = extractMarkdownMeta(primary.localPath);
      // If primary is PDF/TXT and there is a sibling EPUB/MD locally, check it for richer metadata/cover
      if (!extracted.coverPath) {
        const siblingEpub = group.find((g) => g.isLocal && g.localPath && g.ext === 'epub');
        if (siblingEpub?.localPath && siblingEpub !== primary) {
          const epubMeta = extractEpubMeta(siblingEpub.localPath, coversDir);
          extracted = {
            title: extracted.title || epubMeta.title,
            author: extracted.author || epubMeta.author,
            series: extracted.series || epubMeta.series,
            seriesIndex: extracted.seriesIndex ?? epubMeta.seriesIndex,
            genre: extracted.genre || epubMeta.genre,
            language: extracted.language || epubMeta.language,
            publisher: extracted.publisher || epubMeta.publisher,
            publishedYear: extracted.publishedYear || epubMeta.publishedYear,
            isbn: extracted.isbn || epubMeta.isbn,
            description: extracted.description || epubMeta.description,
            coverPath: epubMeta.coverPath ?? null,
          };
        }
      }
    }

    const fallback = parseFilenameFallback(primary.fileName);
    const ov = overrides[assetStem] ?? {};

    // Merge Librera profile state across every rendition filename belonging to this stem
    let bestProgress = 0;
    let bestProgressTime = 0;
    let bestCfi = '';
    let bestPt = '';
    let isFavorite = false;
    let isRecent = false;
    let recentTime = 0;
    let isExcluded = false;
    const tagSet = new Set<string>();
    let bookmarkCount = 0;
    let annotationCount = 0;

    for (const r of renditions) {
      const exactKey = normalizeBookKey(r.fileName);
      const lowerKey = exactKey.toLowerCase();
      const prog =
        progressMap.get(exactKey) ??
        Array.from(progressMap.entries()).find(([k]) => k.toLowerCase() === lowerKey)?.[1];
      if (prog && prog.t >= bestProgressTime) {
        bestProgress = prog.p;
        bestProgressTime = prog.t;
        bestCfi = prog.cfi ?? '';
        bestPt = prog.pt ?? '';
      }
      if (favMap.has(exactKey) || Array.from(favMap.keys()).some((k) => k.toLowerCase() === lowerKey)) {
        isFavorite = true;
      }
      const recEntry =
        recentMap.get(exactKey) ??
        Array.from(recentMap.entries()).find(([k]) => k.toLowerCase() === lowerKey)?.[1];
      if (recEntry) {
        isRecent = true;
        if (recEntry.time > recentTime) recentTime = recEntry.time;
      }
      if (exclMap.has(exactKey) || Array.from(exclMap.keys()).some((k) => k.toLowerCase() === lowerKey)) {
        isExcluded = true;
      }
      for (const [k, tags] of bookToTags.entries()) {
        if (k.toLowerCase() === lowerKey) {
          for (const t of tags) tagSet.add(t);
        }
      }
      bookmarkCount += bmCountByBook.get(lowerKey) ?? 0;
      annotationCount += annCountByBook.get(lowerKey) ?? 0;
    }

    const anyLocal = renditions.some((r) => r.isLocal);
    const anyRemote = renditions.some((r) => r.isRemote);
    const syncState: BookRecord['syncState'] = anyLocal && anyRemote ? 'synced' : anyLocal ? 'local' : 'cloud-only';

    const sidecarCandidate = primary.localPath ? `${primary.localPath}.anymd` : null;
    const sidecarPath = sidecarCandidate && fs.existsSync(sidecarCandidate) ? sidecarCandidate : null;

    books.push({
      id: assetStem,
      assetStem,
      primaryFileName: primary.fileName,
      primaryLocalPath: primary.localPath,
      primaryRemoteRelPath: primary.remoteRelPath,
      ext: primary.ext,
      title: ov.title ?? extracted.title ?? prevRec?.title ?? fallback.title,
      author: ov.author ?? extracted.author ?? prevRec?.author ?? fallback.author,
      series: ov.series ?? extracted.series ?? prevRec?.series ?? '',
      seriesIndex: ov.seriesIndex ?? extracted.seriesIndex ?? prevRec?.seriesIndex ?? null,
      genre: ov.genre ?? extracted.genre ?? prevRec?.genre ?? '',
      language: ov.language ?? extracted.language ?? prevRec?.language ?? '',
      publisher: ov.publisher ?? extracted.publisher ?? prevRec?.publisher ?? '',
      publishedYear: ov.publishedYear ?? extracted.publishedYear ?? prevRec?.publishedYear ?? '',
      isbn: ov.isbn ?? extracted.isbn ?? prevRec?.isbn ?? '',
      description: ov.description ?? extracted.description ?? prevRec?.description ?? '',
      size: primary.size,
      modified: primary.modified,
      coverPath: extracted.coverPath ?? prevRec?.coverPath ?? null,
      renditions,
      tags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
      isFavorite,
      isRecent: isRecent || bestProgressTime > 0,
      recentTime: Math.max(recentTime, bestProgressTime),
      isExcluded,
      progress: bestProgress,
      progressTime: bestProgressTime,
      progressCfi: bestCfi,
      progressPt: bestPt,
      bookmarkCount,
      annotationCount,
      syncState,
      sidecarPath,
    });
  }

  books.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  saveLibraryIndexCache(opts.userDataDir, books);
  return books;
}
