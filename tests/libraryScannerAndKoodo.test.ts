import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LibreraProfileStore } from '../src/sync/libreraSchema';
import { scanLibrary } from '../src/sync/libraryScanner';
import { importKoodoBackupZip } from '../src/sync/koodoBridge';

function createMinimalEpub(): Uint8Array {
  const containerXml = `<?xml version="1.0"?>
  <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
    <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
  </container>`;
  const opf = `<?xml version="1.0" encoding="utf-8"?>
  <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>Dune Chronicles</dc:title>
      <dc:creator>Frank Herbert</dc:creator>
      <dc:language>en</dc:language>
      <dc:publisher>Chilton Books</dc:publisher>
      <dc:date>1965-08-01</dc:date>
      <dc:subject>Science Fiction</dc:subject>
      <meta name="calibre:series" content="Dune"/>
      <meta name="calibre:series_index" content="1"/>
      <meta name="cover" content="cover-img"/>
    </metadata>
    <manifest>
      <item id="cover-img" href="cover.png" media-type="image/png"/>
    </manifest>
  </package>`;
  // Minimal 1x1 PNG bytes
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
  return zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(containerXml),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/cover.png': new Uint8Array(tinyPng),
  });
}

describe('LibraryScanner (Pillar V) & Koodo Bridge', () => {
  let syncRoot: string;
  let userData: string;
  let store: LibreraProfileStore;

  beforeEach(() => {
    syncRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'librera-scan-root-'));
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'librera-scan-data-'));
    store = new LibreraProfileStore(syncRoot, 'Librera', 'device.Windows_TEST');
    store.ensureDirs();
  });

  afterEach(() => {
    fs.rmSync(syncRoot, { recursive: true, force: true });
    fs.rmSync(userData, { recursive: true, force: true });
  });

  it('extracts EPUB OPF metadata + cover and groups same-stem renditions into one card', () => {
    fs.writeFileSync(path.join(store.booksDir, 'dune.epub'), createMinimalEpub());
    fs.writeFileSync(path.join(store.booksDir, 'dune_print.pdf'), Buffer.from('%PDF-1.4\n'));
    fs.writeFileSync(path.join(store.booksDir, 'dune.md'), '# Dune Notes\n');

    const books = scanLibrary({ store, watchedFolders: [], remoteEntries: [], userDataDir: userData });
    expect(books).toHaveLength(1);
    const b = books[0];
    expect(b.assetStem).toBe('dune');
    expect(b.title).toBe('Dune Chronicles');
    expect(b.author).toBe('Frank Herbert');
    expect(b.series).toBe('Dune');
    expect(b.seriesIndex).toBe(1);
    expect(b.publishedYear).toBe('1965');
    expect(b.coverPath && fs.existsSync(b.coverPath)).toBe(true);
    expect(b.renditions.map((r) => r.ext).sort()).toEqual(['epub', 'md', 'pdf']);
  });

  it('imports Koodo Reader data.zip backup into Librera Books/ and profile JSONs', () => {
    const zipBytes = zipSync({
      'book/koodo-1.epub': createMinimalEpub(),
      'config/books.json': strToU8(
        JSON.stringify([{ key: 'koodo-1', name: 'Imported Dune', format: 'epub' }])
      ),
      'config/bookmarks.json': strToU8(
        JSON.stringify([{ bookKey: 'koodo-1', cfi: 'epubcfi(/6/4)', label: 'Arrakis Arrival', percentage: '45%' }])
      ),
      'config/notes.json': strToU8(
        JSON.stringify([{ bookKey: 'koodo-1', text: 'Spice must flow', notes: 'key theme', percentage: 0.48, color: '#FFFBEB', cfi: 'epubcfi(/6/4!/2)' }])
      ),
      'config/recordLocation.json': strToU8(
        JSON.stringify([{ bookKey: 'koodo-1', percentage: '52%', cfi: 'epubcfi(/6/8)' }])
      ),
    });
    const zipPath = path.join(userData, 'data.zip');
    fs.writeFileSync(zipPath, zipBytes);

    const res = importKoodoBackupZip(zipPath, store);
    expect(res.ok).toBe(true);
    expect(res.booksImported).toBe(1);
    expect(res.bookmarksImported).toBe(1);
    expect(res.annotationsImported).toBe(1);
    expect(res.progressImported).toBe(1);

    expect(fs.existsSync(path.join(store.booksDir, 'Imported Dune.epub'))).toBe(true);
    expect(store.loadMergedBookmarks()[0].text).toBe('Arrakis Arrival');
    expect(store.loadMergedAnnotations()[0].text).toContain('Spice must flow');
    expect(store.loadMergedProgress().get('Imported Dune.epub')?.p).toBeCloseTo(0.52);
  });
});
