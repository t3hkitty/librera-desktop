import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import type { KoodoImportResult, WebDavAccountConfig } from '../shared/types';
import { atomicWriteBuffer, normalizeBookKey, stripBom } from './atomicFs';
import { LibreraProfileStore } from './libreraSchema';
import { WebDavClient } from './webdavClient';

interface KoodoBookRow {
  key?: string;
  name?: string;
  path?: string;
  format?: string;
  md5?: string;
}

interface KoodoBookmarkRow {
  bookKey?: string;
  cfi?: string;
  label?: string;
  percentage?: string | number;
  chapter?: string;
}

interface KoodoNoteRow {
  bookKey?: string;
  text?: string;
  notes?: string;
  cfi?: string;
  percentage?: string | number;
  color?: string;
  chapter?: string;
}

interface KoodoLocationRow {
  bookKey?: string;
  cfi?: string;
  percentage?: string | number;
}

function parsePercentage(raw: string | number | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1 ? Math.min(1, raw / 100) : Math.max(0, raw);
  }
  if (typeof raw === 'string') {
    const n = Number.parseFloat(raw.replace('%', '').trim());
    if (Number.isFinite(n)) {
      return n > 1 ? Math.min(1, n / 100) : Math.max(0, n);
    }
  }
  return 0;
}

function safeParseArray<T>(data: Uint8Array | undefined): T[] {
  if (!data) return [];
  try {
    const text = stripBom(new TextDecoder('utf-8').decode(data)).trim();
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * Imports a Koodo Reader `data.zip` backup archive into Librera `Books/` and flat profile JSONs.
 * Zero SQLite required — extracts `book/*` and maps JSON exports (`config/books.json`,
 * `config/bookmarks.json`, `config/notes.json`, `config/recordLocation.json`) cleanly.
 */
export function importKoodoBackupZip(zipPath: string, store: LibreraProfileStore): KoodoImportResult {
  store.ensureDirs();
  const res: KoodoImportResult = {
    ok: true,
    booksImported: 0,
    booksSkipped: 0,
    bookmarksImported: 0,
    annotationsImported: 0,
    progressImported: 0,
    warnings: [],
  };

  if (!fs.existsSync(zipPath)) {
    return { ...res, ok: false, warnings: [`Backup file not found: ${zipPath}`] };
  }

  let files: Record<string, Uint8Array>;
  try {
    const raw = fs.readFileSync(zipPath);
    files = unzipSync(new Uint8Array(raw));
  } catch (err) {
    return {
      ...res,
      ok: false,
      warnings: [`Failed to unzip Koodo backup: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const findJson = (names: string[]): Uint8Array | undefined => {
    for (const n of names) {
      const hit = Object.keys(files).find((k) => k.toLowerCase() === n.toLowerCase());
      if (hit) return files[hit];
    }
    return undefined;
  };

  const bookRows = safeParseArray<KoodoBookRow>(findJson(['config/books.json', 'books.json']));
  const keyToFileName = new Map<string, string>();
  for (const row of bookRows) {
    if (!row.key) continue;
    const rawName = row.name || row.path || row.key;
    const ext = row.format ? `.${row.format.toLowerCase().replace(/^\./, '')}` : '';
    const base = normalizeBookKey(rawName);
    const fileName = ext && !base.toLowerCase().endsWith(ext) ? `${base}${ext}` : base;
    keyToFileName.set(row.key, fileName);
  }

  // Extract book binaries from `book/` inside data.zip without overwriting existing files.
  for (const [entryName, bytes] of Object.entries(files)) {
    const norm = entryName.replace(/\\/g, '/');
    if (!norm.toLowerCase().startsWith('book/') || norm.endsWith('/')) continue;
    const baseName = normalizeBookKey(norm);
    if (!baseName) continue;

    // Koodo sometimes stores books by key without extension; map back using books.json when possible.
    const dotLessKey = baseName.includes('.') ? baseName.slice(0, baseName.lastIndexOf('.')) : baseName;
    const mappedName = keyToFileName.get(baseName) ?? keyToFileName.get(dotLessKey) ?? baseName;
    const dest = path.join(store.booksDir, mappedName);

    if (fs.existsSync(dest)) {
      res.booksSkipped += 1;
      continue;
    }
    atomicWriteBuffer(dest, Buffer.from(bytes));
    res.booksImported += 1;
  }

  // Map Koodo Bookmarks -> Librera `app-Bookmarks.json`
  const bookmarks = safeParseArray<KoodoBookmarkRow>(findJson(['config/bookmarks.json', 'bookmarks.json']));
  for (const bm of bookmarks) {
    const bookFile = bm.bookKey ? keyToFileName.get(bm.bookKey) : undefined;
    if (!bookFile) {
      if (bm.bookKey) res.warnings.push(`Skipped bookmark referencing unknown bookKey "${bm.bookKey}"`);
      continue;
    }
    store.addBookmark({
      bookPathOrName: bookFile,
      text: bm.label || bm.chapter || 'Bookmark',
      p: parsePercentage(bm.percentage),
      pt: bm.chapter || '',
    });
    res.bookmarksImported += 1;
  }

  // Map Koodo Notes/Highlights -> Librera `app-Annotations.json`
  const notes = safeParseArray<KoodoNoteRow>(findJson(['config/notes.json', 'notes.json']));
  for (const note of notes) {
    const bookFile = note.bookKey ? keyToFileName.get(note.bookKey) : undefined;
    if (!bookFile) {
      if (note.bookKey) res.warnings.push(`Skipped note referencing unknown bookKey "${note.bookKey}"`);
      continue;
    }
    const text = [note.text, note.notes].filter(Boolean).join(' — ');
    store.addAnnotation({
      bookPathOrName: bookFile,
      type: 0,
      color: note.color || '#FFFBEB',
      text: text || 'Highlight',
      p: parsePercentage(note.percentage),
      cfi: note.cfi || '',
      pt: note.chapter || '',
    });
    res.annotationsImported += 1;
  }

  // Map Koodo reading positions -> Librera `app-Progress.json`
  const locations = safeParseArray<KoodoLocationRow>(
    findJson(['config/recordLocation.json', 'recordLocation.json', 'config/locations.json'])
  );
  for (const loc of locations) {
    const bookFile = loc.bookKey ? keyToFileName.get(loc.bookKey) : undefined;
    if (!bookFile) continue;
    store.saveProgress(bookFile, {
      p: parsePercentage(loc.percentage),
      cfi: loc.cfi || '',
      t: Date.now(),
    });
    res.progressImported += 1;
  }

  if (Object.keys(files).some((k) => k.toLowerCase().endsWith('.db'))) {
    res.warnings.push(
      'Detected Koodo SQLite (.db) files inside archive. Book files were extracted directly; export JSON notes from Koodo if you also want SQLite-only notes migrated (zero SQLite runtime invariant).'
    );
  }

  return res;
}

/**
 * Pulls a Koodo Reader `data.zip` backup or `book/` files from a WebDAV folder into Librera.
 */
export async function importKoodoFromWebDav(
  account: WebDavAccountConfig,
  store: LibreraProfileStore,
  userDataDir: string,
  koodoSubFolder = 'KoodoReader',
  signal?: AbortSignal
): Promise<KoodoImportResult> {
  store.ensureDirs();
  const client = WebDavClient.fromAccount(account, koodoSubFolder);

  let items;
  try {
    items = await client.list('', signal);
  } catch (err) {
    return {
      ok: false,
      booksImported: 0,
      booksSkipped: 0,
      bookmarksImported: 0,
      annotationsImported: 0,
      progressImported: 0,
      warnings: [`Could not list Koodo WebDAV folder "${koodoSubFolder}": ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const zipEntry = items.find((i) => !i.isFolder && i.name.toLowerCase() === 'data.zip')
    ?? (items.some((i) => i.isFolder && i.name.toLowerCase() === 'backup')
      ? (await client.list('backup', signal)).find((i) => !i.isFolder && i.name.toLowerCase().endsWith('.zip'))
      : undefined);

  if (zipEntry) {
    const tmpZip = path.join(userDataDir, `koodo-import-${Date.now()}.zip`);
    try {
      await client.downloadToFile(zipEntry.path, tmpZip, { expectedSize: zipEntry.size, signal });
      return importKoodoBackupZip(tmpZip, store);
    } finally {
      try {
        if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  // Fallback: list `book/` directory (Depth: 1) and pull books directly
  const bookFolder = items.find((i) => i.isFolder && i.name.toLowerCase() === 'book');
  if (!bookFolder) {
    return {
      ok: false,
      booksImported: 0,
      booksSkipped: 0,
      bookmarksImported: 0,
      annotationsImported: 0,
      progressImported: 0,
      warnings: [`No data.zip, backup/*.zip, or book/ directory found in "${koodoSubFolder}".`],
    };
  }

  const bookEntries = await client.list(bookFolder.path, signal);
  const res: KoodoImportResult = {
    ok: true,
    booksImported: 0,
    booksSkipped: 0,
    bookmarksImported: 0,
    annotationsImported: 0,
    progressImported: 0,
    warnings: [],
  };
  for (const entry of bookEntries) {
    if (entry.isFolder) continue;
    const dest = path.join(store.booksDir, entry.name);
    if (fs.existsSync(dest)) {
      res.booksSkipped += 1;
      continue;
    }
    try {
      await client.downloadToFile(entry.path, dest, { expectedSize: entry.size, signal });
      res.booksImported += 1;
    } catch (err) {
      res.warnings.push(`Failed ${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return res;
}
