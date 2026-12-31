import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebDavClient, WebDavError, parseMultistatusXml } from '../src/sync/webdavClient';
import { WebDavServerFixture } from './webdavServerFixture';

describe('WebDavClient (FileJump-hardened)', () => {
  let fixture: WebDavServerFixture;
  let tmpDir: string;

  beforeEach(async () => {
    fixture = new WebDavServerFixture();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'librera-dav-test-'));
  });

  afterEach(async () => {
    await fixture.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles chunked Range download and resumes cleanly after mid-transfer socket drop', async () => {
    const baseUrl = await fixture.start({
      supportRange: true,
      dropConnectionMidDownloadOnce: true,
    });
    const payload = crypto.randomBytes(320 * 1024); // 320 KiB > 64 KiB chunks
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
    fixture.putFile('Books/bigbook.epub', payload);

    const client = new WebDavClient({
      baseUrl,
      username: 'u',
      password: 'p',
      chunkSizeBytes: 64 * 1024,
      maxRetries: 4,
    });
    const dest = path.join(tmpDir, 'bigbook.epub');
    const res = await client.downloadToFile('Books/bigbook.epub', dest, {
      expectedSize: payload.length,
      chunkSizeBytes: 64 * 1024,
    });

    expect(res.size).toBe(payload.length);
    expect(res.sha256).toBe(expectedHash);
    expect(res.usedRanges).toBe(true);
    expect(fs.readFileSync(dest).equals(payload)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  it('auto-recovers from FileJump HTTP 409 Conflict on MKCOL and PUT', async () => {
    const baseUrl = await fixture.start({
      simulate409OnFirstPut: true,
      simulate409OnMkcol: true,
    });
    const client = new WebDavClient({ baseUrl, retryOn409: true, maxRetries: 4 });
    await client.ensureCollectionPath('profile.Librera/device.Windows_PC');
    expect(client.capabilities.mkcolReturned409).toBe(true);

    const localFile = path.join(tmpDir, 'app-Progress.json');
    fs.writeFileSync(localFile, JSON.stringify({ 'book.epub': { p: 0.42, t: 1234 } }));
    const up = await client.uploadFromFile('profile.Librera/device.Windows_PC/app-Progress.json', localFile, {
      mustBeNew: true,
    });
    expect(up.size).toBeGreaterThan(10);
    expect(fixture.files.has('profile.Librera/device.Windows_PC/app-Progress.json')).toBe(true);
  });

  it('falls back cleanly when server rejects conditional PUT headers (501) and omits ETags', async () => {
    const baseUrl = await fixture.start({
      rejectConditionalPut: true,
      omitEtags: true,
    });
    const client = new WebDavClient({ baseUrl, conditionalPutFallback: true });
    await client.ensureCollectionPath('Books');
    const res = await client.putBuffer('Books/note.txt', Buffer.from('hello world'), { mustBeNew: true });
    expect(res.fellBackFromConditional).toBe(true);
    expect(client.capabilities.supportsConditionalPut).toBe(false);
  });

  it('retries gracefully on transient 429, 503, and 408 errors', async () => {
    const baseUrl = await fixture.start({
      transientFailures: { '429': 1, '503': 1, '408': 1 },
    });
    fixture.putFile('Books/a.txt', 'ok');
    const client = new WebDavClient({ baseUrl, maxRetries: 5 });
    const list = await client.list('Books');
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('a.txt');
  });

  it('parses custom XML prefixes, BOMs, rejects traversal hrefs, and detects HTML login pages', async () => {
    const baseUrl = await fixture.start({
      customXmlPrefix: 'lp1',
      includeBom: true,
      injectPathTraversalHref: true,
      trailingSlashRedirect: true,
    });
    fixture.putFile('Books/safe.epub', 'abc');
    const client = new WebDavClient({ baseUrl });
    const list = await client.list('Books');
    expect(list.map((e) => e.path)).toEqual(['Books/safe.epub']);
    expect(client.capabilities.xmlPrefixDetected).toBe('lp1');

    expect(() =>
      parseMultistatusXml('<!DOCTYPE html><html><body>Login</body></html>', '/dav/')
    ).toThrowError(WebDavError);
  });

  it('passes 6-step diagnostics probe against FileJump-like server', async () => {
    const baseUrl = await fixture.start({
      simulate409OnFirstPut: true,
      rejectConditionalPut: true,
      supportRange: true,
    });
    const client = new WebDavClient({ baseUrl, retryOn409: true, conditionalPutFallback: true });
    const diag = await client.runDiagnostics();
    expect(diag.ok).toBe(true);
    expect(diag.steps).toHaveLength(6);
    expect(diag.capabilities.supportsRangeGet).toBe(true);
    expect(diag.capabilities.supportsConditionalPut).toBe(false);
  });

  it('auto-creates missing remoteFolder parent chain before creating profile folders', async () => {
    const baseUrl = await fixture.start({ supportRange: true });
    const client = WebDavClient.fromAccount({
      baseUrl,
      remoteFolder: 'kittlib/Librera',
      username: 'u',
      password: 'p',
      allowInsecureTls: false,
      timeoutMs: 10000,
      idleTimeoutMs: 10000,
      maxRetries: 3,
      chunkSizeBytes: 64 * 1024,
      requestDelayMs: 0,
      retryOn409: true,
      conditionalPutFallback: true,
    });

    await client.ensureCollectionPath('profile.Librera/device.Win11');
    expect(fixture.folders.has('kittlib')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera/profile.Librera')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera/profile.Librera/device.Win11')).toBe(true);
  });

  it('auto-creates missing remoteFolder during runDiagnostics and warns in Step 2', async () => {
    const baseUrl = await fixture.start({ supportRange: true });
    const client = WebDavClient.fromAccount({
      baseUrl,
      remoteFolder: 'kittlib/Librera',
      username: 'u',
      password: 'p',
      allowInsecureTls: false,
      timeoutMs: 10000,
      idleTimeoutMs: 10000,
      maxRetries: 3,
      chunkSizeBytes: 64 * 1024,
      requestDelayMs: 0,
      retryOn409: true,
      conditionalPutFallback: true,
    });

    const diag = await client.runDiagnostics();
    expect(diag.ok).toBe(true);
    expect(diag.steps).toHaveLength(6);
    expect(diag.steps[1].status).toBe('warn');
    expect(diag.steps[1].detail).toContain('kittlib -> kittlib/Librera');
    expect(fixture.folders.has('kittlib/Librera')).toBe(true);
  });

  it('walks up nested missing folders embedded directly in baseUrl', async () => {
    const baseUrl = await fixture.start({ supportRange: true });
    const client = WebDavClient.fromAccount({
      baseUrl: `${baseUrl}kittlib/Librera/`,
      remoteFolder: '',
      username: 'u',
      password: 'p',
      allowInsecureTls: false,
      timeoutMs: 10000,
      idleTimeoutMs: 10000,
      maxRetries: 3,
      chunkSizeBytes: 64 * 1024,
      requestDelayMs: 0,
      retryOn409: true,
      conditionalPutFallback: true,
    });

    await client.ensureCollectionPath('profile.Librera');
    expect(fixture.folders.has('kittlib')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera')).toBe(true);
    expect(fixture.folders.has('kittlib/Librera/profile.Librera')).toBe(true);
  });

  it('fails diagnostics Step 2 cleanly when the server WebDAV root itself returns 404', async () => {
    const baseUrl = await fixture.start({ supportRange: true });
    // Mirror nginx/FileJump: OPTIONS returns 200 while PROPFIND returns 404 even at /dav/.
    fixture.folders.delete('');
    const client = WebDavClient.fromAccount({
      baseUrl: `${baseUrl}kittlib/Librera/`,
      remoteFolder: '',
      username: 'u',
      password: 'p',
      allowInsecureTls: false,
      timeoutMs: 10000,
      idleTimeoutMs: 10000,
      maxRetries: 1,
      chunkSizeBytes: 64 * 1024,
      requestDelayMs: 0,
      retryOn409: true,
      conditionalPutFallback: true,
    });

    const diag = await client.runDiagnostics();
    expect(diag.ok).toBe(false);
    expect(diag.steps[0].status).toBe('pass');
    expect(diag.steps[1].status).toBe('fail');
    expect(diag.steps[1].detail).toContain('404 Not Found');
  });
});
