import http from 'node:http';
import crypto from 'node:crypto';

export interface FaultConfig {
  simulate409OnFirstPut?: boolean;
  simulate409OnMkcol?: boolean;
  rejectConditionalPut?: boolean;
  omitEtags?: boolean;
  trailingSlashRedirect?: boolean;
  customXmlPrefix?: string;
  includeBom?: boolean;
  supportRange?: boolean;
  dropConnectionMidDownloadOnce?: boolean;
  transientFailures?: Record<string, number>;
  returnHtmlLoginPage?: boolean;
  injectPathTraversalHref?: boolean;
}

interface StoredFile {
  data: Buffer;
  mtime: number;
  etag: string;
}

export class WebDavServerFixture {
  private server: http.Server | null = null;
  readonly files = new Map<string, StoredFile>();
  readonly folders = new Set<string>(['']);
  readonly requestLog: Array<{ method: string; path: string; depth?: string; range?: string }> = [];
  private hitCounts = new Map<string, number>();
  private put409Seen = new Set<string>();
  private droppedDownload = false;
  faults: FaultConfig = { supportRange: true };
  port = 0;
  baseUrl = '';

  async start(initialFaults: FaultConfig = {}): Promise<string> {
    this.faults = { supportRange: true, ...initialFaults };
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test WebDAV server');
    this.port = addr.port;
    this.baseUrl = `http://127.0.0.1:${this.port}/dav/`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  putFile(relPath: string, content: Buffer | string, mtime = Date.now()): string {
    const clean = relPath.replace(/^\/+|\/+$/g, '');
    const parts = clean.split('/');
    let accum = '';
    for (let i = 0; i < parts.length - 1; i++) {
      accum = accum ? `${accum}/${parts[i]}` : parts[i];
      this.folders.add(accum);
    }
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const etag = crypto.createHash('md5').update(buf).digest('hex');
    this.files.set(clean, { data: buf, mtime, etag });
    return etag;
  }

  ensureFolder(relDir: string): void {
    const clean = relDir.replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    const parts = clean.split('/');
    let accum = '';
    for (const p of parts) {
      accum = accum ? `${accum}/${p}` : p;
      this.folders.add(accum);
    }
  }

  private consumeTransientFault(statusKey: string): boolean {
    const map = this.faults.transientFailures;
    if (!map || !map[statusKey]) return false;
    const used = this.hitCounts.get(statusKey) ?? 0;
    if (used < map[statusKey]) {
      this.hitCounts.set(statusKey, used + 1);
      return true;
    }
    return false;
  }

  private xmlEscape(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();
    const urlObj = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    const decodedPath = decodeURIComponent(urlObj.pathname);

    if (!decodedPath.startsWith('/dav')) {
      res.writeHead(404).end('Not found');
      return;
    }

    const relRaw = decodedPath.slice('/dav'.length).replace(/^\/+/, '');
    const relNoSlash = relRaw.replace(/\/+$/, '');
    this.requestLog.push({
      method,
      path: relNoSlash,
      depth: req.headers.depth ? String(req.headers.depth) : undefined,
      range: req.headers.range ? String(req.headers.range) : undefined,
    });

    if (this.faults.returnHtmlLoginPage) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><body><h1>Login Required</h1></body></html>');
      return;
    }

    if (this.consumeTransientFault('503')) {
      res.writeHead(503, 'Service Unavailable').end('Busy');
      return;
    }
    if (this.consumeTransientFault('429')) {
      res.writeHead(429, 'Too Many Requests', { 'Retry-After': '0.1' }).end('Rate limit');
      return;
    }
    if (this.consumeTransientFault('408')) {
      res.writeHead(408, 'Request Timeout').end('Timeout');
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(200, {
        Allow: 'OPTIONS, GET, PUT, DELETE, PROPFIND, MKCOL',
        DAV: '1, 2',
        Server: 'FileJumpFixture/1.0',
      });
      res.end();
      return;
    }

    if (method === 'PROPFIND') {
      if (this.faults.trailingSlashRedirect && this.folders.has(relNoSlash) && !decodedPath.endsWith('/')) {
        res.writeHead(301, { Location: `${decodedPath}/` }).end();
        return;
      }

      const depth = String(req.headers.depth ?? '1');
      const isDir = this.folders.has(relNoSlash);
      const file = this.files.get(relNoSlash);
      if (!isDir && !file) {
        res.writeHead(404).end('Not Found');
        return;
      }

      const pfx = this.faults.customXmlPrefix ?? 'd';
      const nsAttr = pfx ? `xmlns:${pfx}="DAV:"` : `xmlns="DAV:"`;
      const tag = (n: string) => (pfx ? `${pfx}:${n}` : n);

      const responses: string[] = [];
      const pushResp = (hrefPath: string, isFolder: boolean, size: number, mtime: number, etag?: string) => {
        const encodedHref =
          '/dav/' +
          (hrefPath
            ? hrefPath
                .split('/')
                .map((s) => encodeURIComponent(s))
                .join('/') + (isFolder ? '/' : '')
            : '');
        const etagXml = etag && !this.faults.omitEtags ? `<${tag('getetag')}>"${etag}"</${tag('getetag')}>` : '';
        responses.push(
          `<${tag('response')}>` +
            `<${tag('href')}>${this.xmlEscape(encodedHref)}</${tag('href')}>` +
            `<${tag('propstat')}>` +
            `<${tag('prop')}>` +
            `<${tag('resourcetype')}>${isFolder ? `<${tag('collection')}/>` : ''}</${tag('resourcetype')}>` +
            (!isFolder ? `<${tag('getcontentlength')}>${size}</${tag('getcontentlength')}>` : '') +
            `<${tag('getlastmodified')}>${new Date(mtime).toUTCString()}</${tag('getlastmodified')}>` +
            etagXml +
            `</${tag('prop')}>` +
            `<${tag('status')}>HTTP/1.1 200 OK</${tag('status')}>` +
            `</${tag('propstat')}>` +
            `</${tag('response')}>`
        );
      };

      if (isDir) {
        pushResp(relNoSlash, true, 0, Date.now(), 'dir-' + relNoSlash);
        if (depth === '1') {
          const prefix = relNoSlash ? `${relNoSlash}/` : '';
          for (const f of this.folders) {
            if (!f || f === relNoSlash || !f.startsWith(prefix)) continue;
            const rest = f.slice(prefix.length);
            if (!rest.includes('/')) pushResp(f, true, 0, Date.now(), 'dir-' + f);
          }
          for (const [k, v] of this.files.entries()) {
            if (!k.startsWith(prefix)) continue;
            const rest = k.slice(prefix.length);
            if (!rest.includes('/')) pushResp(k, false, v.data.length, v.mtime, v.etag);
          }
          if (this.faults.injectPathTraversalHref) {
            responses.push(
              `<${tag('response')}><${tag('href')}>/dav/../../etc/passwd</${tag('href')}>` +
                `<${tag('propstat')}><${tag('prop')}><${tag('resourcetype')}/></${tag('prop')}>` +
                `<${tag('status')}>HTTP/1.1 200 OK</${tag('status')}></${tag('propstat')}></${tag('response')}>`
            );
          }
        }
      } else if (file) {
        pushResp(relNoSlash, false, file.data.length, file.mtime, file.etag);
      }

      const bom = this.faults.includeBom ? '\uFEFF' : '';
      const xml =
        `${bom}<?xml version="1.0" encoding="utf-8"?>` +
        `<${tag('multistatus')} ${nsAttr}>${responses.join('')}</${tag('multistatus')}>`;
      res.writeHead(207, 'Multi-Status', { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(xml);
      return;
    }

    if (method === 'MKCOL') {
      if (this.folders.has(relNoSlash)) {
        res.writeHead(this.faults.simulate409OnMkcol ? 409 : 405).end('Exists');
        return;
      }
      const parent = relNoSlash.includes('/') ? relNoSlash.slice(0, relNoSlash.lastIndexOf('/')) : '';
      if (parent && !this.folders.has(parent)) {
        res.writeHead(409, 'Conflict').end('Missing parent');
        return;
      }
      this.folders.add(relNoSlash);
      if (this.faults.simulate409OnMkcol) {
        res.writeHead(409, 'Conflict').end('Spurious 409 after create');
        return;
      }
      res.writeHead(201, 'Created').end();
      return;
    }

    if (method === 'PUT') {
      const parent = relNoSlash.includes('/') ? relNoSlash.slice(0, relNoSlash.lastIndexOf('/')) : '';
      if (parent && !this.folders.has(parent)) {
        res.writeHead(409, 'Conflict').end('Parent collection does not exist');
        return;
      }
      if (this.faults.simulate409OnFirstPut && !this.put409Seen.has(relNoSlash)) {
        this.put409Seen.add(relNoSlash);
        res.writeHead(409, 'Conflict').end('Transient FileJump 409 lock');
        return;
      }
      if (this.faults.rejectConditionalPut && (req.headers['if-match'] || req.headers['if-none-match'])) {
        res.writeHead(501, 'Not Implemented').end('Conditional PUT unsupported');
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const existing = this.files.get(relNoSlash);
        const ifMatch = req.headers['if-match'] ? String(req.headers['if-match']).replace(/^"|"$/g, '') : null;
        if (ifMatch && existing && existing.etag !== ifMatch) {
          res.writeHead(412, 'Precondition Failed').end();
          return;
        }
        if (req.headers['if-none-match'] === '*' && existing) {
          res.writeHead(412, 'Precondition Failed').end();
          return;
        }
        const ocMtime = req.headers['x-oc-mtime'] ? Number.parseInt(String(req.headers['x-oc-mtime']), 10) * 1000 : Date.now();
        const etag = this.putFile(relNoSlash, buf, Number.isFinite(ocMtime) && ocMtime > 0 ? ocMtime : Date.now());
        const hdrs: Record<string, string> = {};
        if (!this.faults.omitEtags) hdrs.ETag = `"${etag}"`;
        res.writeHead(existing ? 204 : 201, hdrs).end();
      });
      return;
    }

    if (method === 'GET') {
      const file = this.files.get(relNoSlash);
      if (!file) {
        res.writeHead(404).end('Not Found');
        return;
      }
      const rangeHeader = req.headers.range ? String(req.headers.range) : null;
      const total = file.data.length;

      if (rangeHeader && this.faults.supportRange) {
        const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number.parseInt(m[1], 10);
          const end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
          if (start >= total) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end();
            return;
          }
          const slice = file.data.subarray(start, end + 1);
          const hdrs: Record<string, string> = {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
          };
          if (!this.faults.omitEtags) hdrs.ETag = `"${file.etag}"`;
          res.writeHead(206, 'Partial Content', hdrs);

          if (this.faults.dropConnectionMidDownloadOnce && !this.droppedDownload && slice.length > 1024) {
            this.droppedDownload = true;
            res.write(slice.subarray(0, Math.floor(slice.length / 2)));
            setTimeout(() => req.socket.destroy(), 20);
            return;
          }
          res.end(slice);
          return;
        }
      }

      const hdrs: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(total),
      };
      if (!this.faults.omitEtags) hdrs.ETag = `"${file.etag}"`;
      res.writeHead(200, hdrs);
      res.end(file.data);
      return;
    }

    if (method === 'DELETE') {
      if (this.files.has(relNoSlash)) {
        this.files.delete(relNoSlash);
        res.writeHead(204).end();
        return;
      }
      if (this.folders.has(relNoSlash)) {
        this.folders.delete(relNoSlash);
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
      return;
    }

    res.writeHead(405).end();
  }
}
