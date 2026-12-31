import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportAnymdSidecar, LibreraProfileStore, parseYamlFrontmatter } from '../src/sync/libreraSchema';
import { WebDavSyncEngine } from '../src/sync/webdavSync';
import { scanLibrary } from '../src/sync/libraryScanner';
import type { WebDavAccountConfig } from '../src/shared/types';
import { WebDavServerFixture } from './webdavServerFixture';

describe('Librera Android ↔ Windows WebDAV Sync Roundtrip', () => {
  let fixture: WebDavServerFixture;
  let syncRoot: string;
  let userData: string;
  let account: WebDavAccountConfig;

  beforeEach(async () => {
    fixture = new WebDavServerFixture();
    const baseUrl = await fixture.start({ supportRange: true, simulate409OnFirstPut: false });
    syncRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'librera-win-root-'));
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'librera-win-data-'));
    account = {
      baseUrl,
      remoteFolder: 'kittlib/Librera',
      username: 't3hkitty',
      password: 'secret',
      allowInsecureTls: false,
      timeoutMs: 10000,
      idleTimeoutMs: 10000,
      maxRetries: 3,
      chunkSizeBytes: 64 * 1024,
      requestDelayMs: 0,
      retryOn409: true,
      conditionalPutFallback: true,
    };
  });

  afterEach(async () => {
    await fixture.stop();
    fs.rmSync(syncRoot, { recursive: true, force: true });
    fs.rmSync(userData, { recursive: true, force: true });
  });

  it('syncs Android profile without touching Books/ in metadata-first mode, preserves sibling files, and obeys 24h clock tolerance', async () => {
    const now = Date.now();
    // Seed simulated Android Librera profile & book on FileJump-style remote folder
    fixture.putFile(
      'kittlib/Librera/Books/dune.epub',
      Buffer.from('FAKE_EPUB_CONTENT_FOR_SYNC_TEST_'.repeat(3000))
    );
    fixture.putFile(
      'kittlib/Librera/profile.Librera/device.Pixel_9/app-Progress.json',
      JSON.stringify({
        'dune.epub': { p: 0.35, pt: 'Chapter 3', cfi: 'epubcfi(/6/6!/4/2)', t: now - 10_000, z: 100, sp: false, cp: false, dp: false, dc: false, lk: 0, x: 0, y: 0, s: 35, d: 0, rtl: false },
        'future_clock.epub': { p: 0.99, t: now + 7 * 24 * 60 * 60 * 1000, z: 100, sp: false, cp: false, dp: false, dc: false, lk: 0, x: 0, y: 0, s: 35, d: 0, rtl: false },
      })
    );
    fixture.putFile(
      'kittlib/Librera/profile.Librera/device.Pixel_9/app-Bookmarks.json',
      JSON.stringify({
        '1700000001000': { path: 'internal-storage:/Librera/Books/dune.epub', text: 'Fear is the mind-killer', p: 0.35, t: 1700000001000, isF: false },
      })
    );
    fixture.putFile(
      'kittlib/Librera/profile.Librera/device.Pixel_9/app-Annotations.json',
      JSON.stringify({
        '1700000002000': { path: 'internal-storage:/Librera/Books/dune.epub', t: 1700000002000, type: 0, color: '#FFFBEB', text: 'Litany', page: 12, p: 0.35, rects: '', cfi: 'epubcfi(/6/6!/4/4)', pt: 'Ch3' },
      })
    );
    fixture.putFile(
      'kittlib/Librera/profile.Librera/device.Pixel_9/app-Tags2.json',
      JSON.stringify({ scifi: ['internal-storage:/Librera/Books/dune.epub'] })
    );

    const store = new LibreraProfileStore(syncRoot, 'Librera', 'device.Windows_TESTPC');
    const engine = new WebDavSyncEngine();

    const sync1 = await engine.runSync({ account, store, userDataDir: userData, mode: 'metadata-first' });
    expect(sync1.ok).toBe(true);
    expect(sync1.downloadedCount).toBe(4);

    // Verify ZERO PROPFIND requests crawled Books/ during metadata-first sync!
    const booksPropfinds = fixture.requestLog.filter(
      (r) => r.method === 'PROPFIND' && r.path.toLowerCase().includes('/books')
    );
    expect(booksPropfinds).toHaveLength(0);

    // Verify book was NOT auto-downloaded yet
    expect(fs.existsSync(path.join(store.booksDir, 'dune.epub'))).toBe(false);

    // Run chunked remote catalog scan on demand
    const catalog = await engine.scanRemoteCatalogChunked({
      account,
      store,
      userDataDir: userData,
      rootSubFolder: 'Books',
      resume: false,
    });
    expect(catalog.complete).toBe(true);
    expect(catalog.books.some((b) => b.name === 'dune.epub')).toBe(true);

    // Windows merges Android state + respects 24h clock tolerance
    const mergedProg = store.loadMergedProgress(now);
    expect(mergedProg.get('dune.epub')?.p).toBeCloseTo(0.35);
    expect(mergedProg.get('dune.epub')?.cfi).toBe('epubcfi(/6/6!/4/2)');

    // Save a sane timestamp locally for future_clock.epub — future clock (+7 days) MUST NOT win!
    store.saveProgress('future_clock.epub', { p: 0.2, t: now });
    const mergedAfter = store.loadMergedProgress(now);
    expect(mergedAfter.get('future_clock.epub')?.p).toBeCloseTo(0.2);

    // Download dune.epub on demand via chunked Range transfer
    const dl = await engine.downloadRemoteBook({
      account,
      store,
      remoteRelPath: 'Books/dune.epub',
    });
    expect(fs.existsSync(dl.localPath)).toBe(true);
    expect(dl.usedRanges).toBe(true);

    // Advance progress + bookmark on Windows device ONLY
    store.saveProgress('dune.epub', { p: 0.62, cfi: 'epubcfi(/6/10!/4/2)', pt: 'Chapter 7', t: now + 1000 });
    store.addBookmark({ bookPathOrName: 'dune.epub', text: 'Windows mark', p: 0.62 });

    const sync2 = await engine.runSync({ account, store, userDataDir: userData, mode: 'metadata-first' });
    expect(sync2.ok).toBe(true);

    // Verify Windows wrote to device.Windows_TESTPC/ and did NOT clobber device.Pixel_9/
    expect(fixture.files.has('kittlib/Librera/profile.Librera/device.Windows_TESTPC/app-Progress.json')).toBe(true);
    const androidOrig = JSON.parse(
      fixture.files.get('kittlib/Librera/profile.Librera/device.Pixel_9/app-Progress.json')!.data.toString('utf8')
    );
    expect(androidOrig['dune.epub'].p).toBeCloseTo(0.35);

    // Export .anymd YAML sidecar and verify unknown-key preservation
    const books = scanLibrary({ store, watchedFolders: [], remoteEntries: catalog.books, userDataDir: userData });
    const dune = books.find((b) => b.assetStem === 'dune')!;
    expect(dune.syncState).toBe('synced');
    expect(dune.tags).toContain('scifi');

    const sidecarPath = path.join(store.booksDir, 'dune.epub.anymd');
    fs.writeFileSync(sidecarPath, '---\ncustom_key: keep_me\n---\n\n<!-- USER_NOTES -->\nMy custom note\n');
    exportAnymdSidecar(dune, store.loadMergedBookmarks(), store.loadMergedAnnotations(), sidecarPath);
    const parsed = parseYamlFrontmatter(fs.readFileSync(sidecarPath, 'utf8'));
    expect(parsed.frontmatter.custom_key).toBe('keep_me');
    expect(parsed.body).toContain('My custom note');
  });

  it('preserves both versions on simultaneous book conflict in full-mirror mode', async () => {
    const t0 = Date.now() - 50_000;
    const store = new LibreraProfileStore(syncRoot, 'Librera', 'device.Windows_PC');
    const engine = new WebDavSyncEngine();

    fixture.putFile('kittlib/Librera/Books/novel.txt', 'v1 baseline', t0);
    const s1 = await engine.runSync({ account, store, userDataDir: userData, mode: 'full-mirror' });
    expect(s1.ok).toBe(true);

    // Edit BOTH sides after baseline
    const localBook = path.join(store.booksDir, 'novel.txt');
    fs.writeFileSync(localBook, 'v2 windows edit');
    const futureMtime = new Date(Date.now() + 5000);
    fs.utimesSync(localBook, futureMtime, futureMtime);
    fixture.putFile('kittlib/Librera/Books/novel.txt', 'v2 android edit', Date.now() + 10_000);

    const s2 = await engine.runSync({ account, store, userDataDir: userData, mode: 'full-mirror' });
    expect(s2.ok).toBe(true);
    expect(s2.conflictCount).toBe(1);
    const filesInBooks = fs.readdirSync(store.booksDir);
    expect(filesInBooks.some((f) => f.includes('conflict'))).toBe(true);
    expect(fs.readFileSync(localBook, 'utf8')).toBe('v2 android edit');
  });

  it('auto-creates missing remoteFolder parent chain during metadata-first sync', async () => {
    const store = new LibreraProfileStore(syncRoot, 'Librera', 'device.Windows_NEW');
    store.saveProgress('dune.epub', { p: 0.15, t: Date.now() });
    const engine = new WebDavSyncEngine();

    expect(fixture.folders.has('kittlib')).toBe(false);
    expect(fixture.folders.has('kittlib/Librera')).toBe(false);

    const res = await engine.runSync({ account, store, userDataDir: userData, mode: 'metadata-first' });
    expect(res.ok).toBe(true);
    expect(res.errorCount).toBe(0);
    expect(fixture.folders.has('kittlib')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera/profile.Librera')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera/profile.Librera/device.Windows_NEW')).toBe(true);
  });
});
