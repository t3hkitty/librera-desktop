import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import type {
  WebDavAccountConfig,
  WebDavCapabilities,
  WebDavDiagnosticStep,
  WebDavDiagnosticsResult,
  WebDavEntry,
} from '../shared/types';
import { renameWithWindowsRetry, sleep, stripBom } from './atomicFs';

export class WebDavError extends Error {
  readonly code: number;
  readonly method: string;
  readonly path: string;
  readonly retryable: boolean;
  readonly networkCode?: string;

  constructor(
    message: string,
    opts: { code?: number; method?: string; path?: string; retryable?: boolean; networkCode?: string } = {}
  ) {
    super(message);
    this.name = 'WebDavError';
    this.code = opts.code ?? 0;
    this.method = opts.method ?? '';
    this.path = opts.path ?? '';
    this.retryable = opts.retryable ?? false;
    this.networkCode = opts.networkCode;
  }
}

export interface WebDavClientOptions {
  baseUrl: string;
  davBaseUrl?: string;
  remoteFolder?: string;
  username?: string;
  password?: string;
  allowInsecureTls?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxRetries?: number;
  chunkSizeBytes?: number;
  requestDelayMs?: number;
  retryOn409?: boolean;
  conditionalPutFallback?: boolean;
  userAgent?: string;
}

export interface TransferProgress {
  bytesDone: number;
  bytesTotal: number;
  resumedFrom?: number;
}

export interface UploadOptions {
  ifMatch?: string | null;
  mustBeNew?: boolean;
  mtimeMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: TransferProgress) => void;
}

export interface DownloadOptions {
  expectedSize?: number;
  chunkSizeBytes?: number;
  signal?: AbortSignal;
  onProgress?: (p: TransferProgress) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB chunked Range downloads for FileJump reliability
const DEFAULT_USER_AGENT = 'LibreraDesktop/0.1.0 (FileJump-Hardened WebDAV; Windows)';

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const PROPFIND_XML =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">' +
  '<d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop>' +
  '</d:propfind>';

export function normalizeWebDavUrl(rawUrl: string): URL {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    throw new WebDavError('WebDAV URL is empty.', { retryable: false });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebDavError(`Invalid WebDAV URL: ${trimmed}`, { retryable: false });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebDavError(`Unsupported WebDAV protocol "${parsed.protocol}". Use http:// or https://.`, {
      retryable: false,
    });
  }
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname += '/';
  }
  parsed.hash = '';
  return parsed;
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function cleanEtag(etag?: string | null): string | null {
  if (!etag) return null;
  let s = etag.trim();
  if (s.startsWith('W/')) s = s.slice(2).trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) s = s.slice(1, -1);
  return s || null;
}

export function safeRelPath(raw: string): string | null {
  if (raw.includes('\0')) return null;
  const parts = raw.replace(/\\/g, '/').split('/');
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    clean.push(part);
  }
  return clean.join('/');
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function encodeRelPath(relPath: string): string {
  const safe = safeRelPath(relPath);
  if (safe === null) {
    throw new WebDavError(`Unsafe WebDAV relative path: ${relPath}`, { retryable: false, path: relPath });
  }
  if (!safe) return '';
  return safe
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function joinRelPath(...parts: string[]): string {
  const raw = parts
    .map((p) => (p || '').trim().replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
  const safe = safeRelPath(raw);
  if (safe === null) {
    throw new WebDavError(`Unsafe WebDAV path join: ${raw}`, { retryable: false, path: raw });
  }
  return safe;
}

/**
 * Namespace-agnostic, case-insensitive multistatus XML parser handling `d:`, `D:`, `DAV:`,
 * `lp1:`, unprefixed tags, BOMs, CDATA, HTML entities, and accidental HTML login pages.
 */
export function parseMultistatusXml(
  xmlRaw: string,
  rootPathDecoded: string
): { entries: WebDavEntry[]; xmlPrefix: string } {
  const text = stripBom(xmlRaw).trim();
  if (!text) {
    throw new WebDavError('WebDAV server returned an empty PROPFIND body.', { retryable: true });
  }
  const lowerHead = text.slice(0, 512).toLowerCase();
  if (lowerHead.includes('<!doctype html') || (lowerHead.includes('<html') && !lowerHead.includes('multistatus'))) {
    throw new WebDavError(
      'WebDAV server returned an HTML page instead of XML multistatus (check URL endpoint or login/WAF rules).',
      { retryable: false }
    );
  }

  let xmlPrefix = 'none';
  const prefixMatch = text.match(/<([a-zA-Z0-9_-]+):multistatus\b/i);
  if (prefixMatch) xmlPrefix = prefixMatch[1];

  const normalizedRoot = (() => {
    const p = rootPathDecoded.replace(/\/+/g, '/');
    return p.endsWith('/') ? p : p + '/';
  })();

  const toRelative = (hrefRaw: string): string | null => {
    let p = decodeXmlEntities(hrefRaw.trim());
    const schemeIdx = p.indexOf('://');
    if (schemeIdx >= 0) {
      const slashIdx = p.indexOf('/', schemeIdx + 3);
      p = slashIdx >= 0 ? p.slice(slashIdx) : '/';
    }
    const qIdx = p.indexOf('?');
    if (qIdx >= 0) p = p.slice(0, qIdx);
    p = safeDecodeURIComponent(p).replace(/\/+/g, '/');

    if (p.toLowerCase().startsWith(normalizedRoot.toLowerCase())) {
      return safeRelPath(p.slice(normalizedRoot.length));
    }
    if ((p + '/').toLowerCase() === normalizedRoot.toLowerCase()) {
      return '';
    }
    return null;
  };

  // Split each <*:response ...>...</*:response> block robustly
  const responseRegex = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  const entries: WebDavEntry[] = [];
  let match: RegExpExecArray | null;

  const extractTagText = (block: string, localName: string): string | null => {
    const re = new RegExp(
      `<(?:[a-zA-Z0-9_-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>`,
      'i'
    );
    const m = re.exec(block);
    if (!m) return null;
    const inner = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    return decodeXmlEntities(inner);
  };

  while ((match = responseRegex.exec(text)) !== null) {
    const block = match[1];
    const href = extractTagText(block, 'href');
    if (!href) continue;
    const relPath = toRelative(href);
    if (relPath === null) continue;

    let isFolder = false;
    let size = 0;
    let modified = 0;
    let etag: string | null = null;

    const propstatRegex = /<(?:[a-zA-Z0-9_-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?propstat>/gi;
    let psMatch: RegExpExecArray | null;
    let sawPropstat = false;

    while ((psMatch = propstatRegex.exec(block)) !== null) {
      sawPropstat = true;
      const ps = psMatch[1];
      const statusText = extractTagText(ps, 'status');
      if (statusText && !/\b2\d\d\b/.test(statusText)) continue;

      if (/<(?:[a-zA-Z0-9_-]+:)?collection\b[^>]*\/?>/i.test(ps)) {
        isFolder = true;
      }
      const lenStr = extractTagText(ps, 'getcontentlength');
      if (lenStr) {
        const parsedLen = Number.parseInt(lenStr, 10);
        if (Number.isFinite(parsedLen) && parsedLen >= 0) size = parsedLen;
      }
      const modStr = extractTagText(ps, 'getlastmodified');
      if (modStr) {
        const parsedMod = Date.parse(modStr);
        if (Number.isFinite(parsedMod) && parsedMod > 0) modified = parsedMod;
      }
      const etagStr = extractTagText(ps, 'getetag');
      if (etagStr) {
        etag = cleanEtag(etagStr);
      }
    }

    if (!sawPropstat) {
      isFolder = href.endsWith('/');
    }

    const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
    entries.push({ path: relPath, name, isFolder, size, modified, etag });
  }

  return { entries, xmlPrefix };
}

interface RawHttpResult {
  status: number;
  statusMessage: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export class WebDavClient {
  readonly rootUrl: URL;
  readonly davBaseUrl: URL;
  readonly remoteFolder: string;
  readonly rootPathDecoded: string;
  private rootEnsured = false;
  private readonly username: string;
  private readonly password: string;
  private readonly authHeader: string | null;
  private readonly allowInsecureTls: boolean;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly chunkSizeBytes: number;
  private readonly requestDelayMs: number;
  private readonly retryOn409: boolean;
  private readonly conditionalPutFallback: boolean;
  private readonly userAgent: string;
  private lastRequestAt = 0;
  private readonly inflightMkcol = new Map<string, Promise<void>>();
  readonly capabilities: WebDavCapabilities = {
    supportsEtag: false,
    supportsConditionalPut: true,
    supportsRangeGet: false,
    supportsOcMTime: true,
    slashRedirected: false,
    mkcolReturned409: false,
    xmlPrefixDetected: 'none',
  };

  constructor(options: WebDavClientOptions | WebDavAccountConfig) {
    this.rootUrl = normalizeWebDavUrl(options.baseUrl);
    this.davBaseUrl =
      'davBaseUrl' in options && options.davBaseUrl
        ? normalizeWebDavUrl(options.davBaseUrl)
        : new URL(this.rootUrl.toString());
    const rawRemote =
      'remoteFolder' in options && typeof options.remoteFolder === 'string'
        ? options.remoteFolder
        : '';
    this.remoteFolder = safeRelPath(rawRemote) ?? '';
    this.rootPathDecoded = safeDecodeURIComponent(this.rootUrl.pathname);
    this.username = options.username ?? '';
    this.password = options.password ?? '';
    this.authHeader =
      this.username || this.password
        ? 'Basic ' + Buffer.from(`${this.username}:${this.password}`, 'utf8').toString('base64')
        : null;
    this.allowInsecureTls = Boolean(options.allowInsecureTls);
    this.timeoutMs = Math.max(2000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.idleTimeoutMs = Math.max(2000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.maxRetries = Math.max(0, Math.min(8, options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.chunkSizeBytes = Math.max(64 * 1024, options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE);
    this.requestDelayMs = Math.max(0, options.requestDelayMs ?? 0);
    this.retryOn409 = options.retryOn409 ?? true;
    this.conditionalPutFallback = options.conditionalPutFallback ?? true;
    this.userAgent = ('userAgent' in options && options.userAgent) || DEFAULT_USER_AGENT;
  }

  static fromAccount(account: WebDavAccountConfig, subFolder?: string): WebDavClient {
    const davBase = normalizeWebDavUrl(account.baseUrl);
    const root = new URL(davBase.toString());
    const folder = (subFolder ?? account.remoteFolder ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (folder) {
      const encoded = encodeRelPath(folder);
      if (encoded) {
        root.pathname = root.pathname.replace(/\/+$/, '') + '/' + encoded + '/';
      }
    }
    return new WebDavClient({
      baseUrl: root.toString(),
      davBaseUrl: davBase.toString(),
      remoteFolder: folder,
      username: account.username,
      password: account.password,
      allowInsecureTls: account.allowInsecureTls,
      timeoutMs: account.timeoutMs,
      idleTimeoutMs: account.idleTimeoutMs,
      maxRetries: account.maxRetries,
      chunkSizeBytes: account.chunkSizeBytes,
      requestDelayMs: account.requestDelayMs,
      retryOn409: account.retryOn409,
      conditionalPutFallback: account.conditionalPutFallback,
    });
  }

  buildUrl(relPath: string, asFolder = false): URL {
    const safe = safeRelPath(relPath);
    if (safe === null) {
      throw new WebDavError(`Unsafe WebDAV path: ${relPath}`, { retryable: false, path: relPath });
    }
    const target = new URL(this.rootUrl.toString());
    if (safe) {
      const encoded = safe
        .split('/')
        .map((s) => encodeURIComponent(s))
        .join('/');
      target.pathname = target.pathname.replace(/\/+$/, '') + '/' + encoded + (asFolder ? '/' : '');
    } else if (!target.pathname.endsWith('/')) {
      target.pathname += '/';
    }
    return target;
  }

  private async applyPacing(signal?: AbortSignal): Promise<void> {
    if (this.requestDelayMs <= 0) return;
    const elapsed = Date.now() - this.lastRequestAt;
    if (elapsed < this.requestDelayMs) {
      await sleep(this.requestDelayMs - elapsed, signal);
    }
    this.lastRequestAt = Date.now();
  }

  private isSameOrigin(a: URL, b: URL): boolean {
    return a.protocol === b.protocol && a.hostname.toLowerCase() === b.hostname.toLowerCase() && a.port === b.port;
  }

  private isSlashOnlyRedirect(from: URL, to: URL): boolean {
    if (!this.isSameOrigin(from, to)) return false;
    const stripSlash = (p: string) => p.replace(/\/+$/, '');
    return from.pathname !== to.pathname && stripSlash(from.pathname) === stripSlash(to.pathname);
  }

  private computeBackoffMs(attempt: number, retryAfterHeader?: string | string[]): number {
    const ra = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    if (ra) {
      const seconds = Number.parseFloat(ra);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(30_000, Math.round(seconds * 1000));
      }
      const dateMs = Date.parse(ra);
      if (Number.isFinite(dateMs)) {
        return Math.max(200, Math.min(30_000, dateMs - Date.now()));
      }
    }
    const base = Math.min(8000, 350 * Math.pow(2, attempt));
    const jitter = Math.floor(Math.random() * 250);
    return base + jitter;
  }

  private isRetryableStatus(status: number): boolean {
    if (status === 401 || status === 403 || status === 507) return false;
    if (status === 409) return this.retryOn409;
    return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  }

  private sendOnce(
    method: string,
    target: URL,
    headers: Record<string, string>,
    body?: Buffer | string,
    signal?: AbortSignal
  ): Promise<RawHttpResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new WebDavError('Request cancelled', { method, path: target.pathname, retryable: false }));
        return;
      }

      const lib = target.protocol === 'https:' ? https : http;
      const reqHeaders: Record<string, string> = {
        'User-Agent': this.userAgent,
        ...headers,
      };
      if (this.authHeader) reqHeaders.Authorization = this.authHeader;
      if (body !== undefined) {
        const len = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body, 'utf8');
        reqHeaders['Content-Length'] = String(len);
      }

      let settled = false;
      const fail = (err: WebDavError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const req = lib.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || undefined,
          path: target.pathname + target.search,
          method,
          headers: reqHeaders,
          rejectUnauthorized: !this.allowInsecureTls,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => {
            chunks.push(c);
          });
          res.on('error', (e: NodeJS.ErrnoException) => {
            fail(
              new WebDavError(`${method} ${target.pathname} response error: ${e.message}`, {
                method,
                path: target.pathname,
                retryable: true,
                networkCode: e.code,
              })
            );
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({
              status: res.statusCode ?? 0,
              statusMessage: res.statusMessage ?? '',
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        }
      );

      const overallTimer = setTimeout(() => {
        req.destroy(new Error(`Timeout after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      req.setTimeout(this.idleTimeoutMs, () => {
        req.destroy(new Error(`Idle socket timeout after ${this.idleTimeoutMs}ms`));
      });

      const onAbort = () => {
        req.destroy(new Error('Request cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(overallTimer);
        signal?.removeEventListener('abort', onAbort);
      };

      req.on('error', (e: NodeJS.ErrnoException) => {
        const cancelled = signal?.aborted === true;
        const retryable = !cancelled && (RETRYABLE_NETWORK_CODES.has(e.code ?? '') || /timeout/i.test(e.message));
        fail(
          new WebDavError(`${method} ${target.pathname} failed: ${e.message}`, {
            method,
            path: target.pathname,
            retryable,
            networkCode: e.code,
          })
        );
      });

      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  private async requestWithRetry(
    method: string,
    target: URL,
    headers: Record<string, string>,
    body?: Buffer | string,
    opts: { signal?: AbortSignal; acceptedStatuses?: number[]; allow409AsRetry?: boolean } = {}
  ): Promise<RawHttpResult> {
    let currentUrl = target;
    let redirectCount = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.applyPacing(opts.signal);
      try {
        const res = await this.sendOnce(method, currentUrl, headers, body, opts.signal);

        if ((res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) && res.headers.location) {
          if (redirectCount >= 2) {
            throw new WebDavError(`Too many redirects on ${method} ${currentUrl.pathname}`, {
              code: res.status,
              method,
              path: currentUrl.pathname,
              retryable: false,
            });
          }
          const resolved = new URL(String(res.headers.location), currentUrl);
          if (!this.isSameOrigin(currentUrl, resolved)) {
            throw new WebDavError(
              `Refused cross-origin redirect from ${currentUrl.origin} to ${resolved.origin} (credentials protected).`,
              { code: res.status, method, path: currentUrl.pathname, retryable: false }
            );
          }
          if (this.isSlashOnlyRedirect(currentUrl, resolved)) {
            this.capabilities.slashRedirected = true;
            currentUrl = resolved;
            redirectCount++;
            attempt--;
            continue;
          }
          // Same-origin non-slash redirect (e.g. reverse proxy path rewrite): follow safely.
          currentUrl = resolved;
          redirectCount++;
          attempt--;
          continue;
        }

        if (opts.acceptedStatuses?.includes(res.status)) {
          return res;
        }
        if (res.status >= 200 && res.status < 300) {
          return res;
        }

        const retryable =
          (res.status === 409 ? opts.allow409AsRetry ?? this.retryOn409 : this.isRetryableStatus(res.status)) &&
          attempt < this.maxRetries;
        if (retryable) {
          const wait = this.computeBackoffMs(attempt, res.headers['retry-after']);
          await sleep(wait, opts.signal);
          continue;
        }

        throw new WebDavError(`${res.status} ${res.statusMessage} (${method} ${currentUrl.pathname})`, {
          code: res.status,
          method,
          path: currentUrl.pathname,
          retryable: this.isRetryableStatus(res.status),
        });
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new WebDavError('Operation cancelled', { method, path: currentUrl.pathname, retryable: false });
        }
        if (err instanceof WebDavError && err.retryable && attempt < this.maxRetries) {
          await sleep(this.computeBackoffMs(attempt), opts.signal);
          continue;
        }
        throw err;
      }
    }

    throw new WebDavError(`Exhausted retries for ${method} ${currentUrl.pathname}`, {
      method,
      path: currentUrl.pathname,
      retryable: false,
    });
  }

  async options(relPath = '', signal?: AbortSignal): Promise<RawHttpResult> {
    return this.requestWithRetry('OPTIONS', this.buildUrl(relPath, true), {}, undefined, {
      signal,
      acceptedStatuses: [200, 204, 405],
    });
  }

  async propfind(relPath: string, depth: '0' | '1', asFolder = true, signal?: AbortSignal): Promise<WebDavEntry[]> {
    const target = this.buildUrl(relPath, asFolder);
    const res = await this.requestWithRetry(
      'PROPFIND',
      target,
      {
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
      },
      PROPFIND_XML,
      { signal, allow409AsRetry: false }
    );
    const { entries, xmlPrefix } = parseMultistatusXml(res.body.toString('utf8'), this.rootPathDecoded);
    if (xmlPrefix !== 'none') this.capabilities.xmlPrefixDetected = xmlPrefix;
    if (entries.some((e) => Boolean(e.etag))) this.capabilities.supportsEtag = true;
    return entries;
  }

  async statFolder(relPath = '', signal?: AbortSignal): Promise<WebDavEntry | null> {
    const entries = await this.propfind(relPath, '0', true, signal);
    return entries[0] ?? null;
  }

  async stat(relPath: string, signal?: AbortSignal): Promise<WebDavEntry | null> {
    const safe = safeRelPath(relPath);
    if (safe === null) throw new WebDavError(`Unsafe path: ${relPath}`, { retryable: false, path: relPath });
    if (!safe) return this.statFolder('', signal);
    const entries = await this.propfind(safe, '0', false, signal);
    return entries[0] ?? null;
  }

  /** Lists direct children of one folder (Depth: 1 only — never recursive). */
  async list(relPath = '', signal?: AbortSignal): Promise<WebDavEntry[]> {
    const self = safeRelPath(relPath) ?? '';
    const entries = await this.propfind(self, '1', true, signal);
    return entries.filter((e) => e.path.toLowerCase() !== self.toLowerCase());
  }

  private async statAbsoluteFolder(target: URL, signal?: AbortSignal): Promise<boolean> {
    const res = await this.requestWithRetry(
      'PROPFIND',
      target,
      {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      PROPFIND_XML,
      { signal, acceptedStatuses: [200, 207, 404], allow409AsRetry: false }
    );
    return res.status === 200 || res.status === 207;
  }

  private async mkcolAbsoluteFolder(
    targetWithSlash: URL,
    labelForError: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    const res = await this.requestWithRetry(
      'MKCOL',
      targetWithSlash,
      {},
      undefined,
      { signal, acceptedStatuses: [200, 201, 204, 301, 405, 409], allow409AsRetry: false }
    );
    if (res.status === 200 || res.status === 201 || res.status === 204 || res.status === 301) {
      return true;
    }
    if (res.status === 405) {
      return false;
    }
    if (res.status === 409) {
      this.capabilities.mkcolReturned409 = true;
      // On WebDAV servers, 409 on MKCOL means either the parent collection does not exist OR
      // the server returned a spurious conflict when the collection already exists. Check with PROPFIND.
      if (await this.statAbsoluteFolder(targetWithSlash, signal).catch(() => false)) {
        return false;
      }
      // Fallback for servers (e.g. nginx/FileJump) that reject trailing slash on MKCOL.
      if (targetWithSlash.pathname.length > 1 && targetWithSlash.pathname.endsWith('/')) {
        const noSlash = new URL(targetWithSlash.toString());
        noSlash.pathname = noSlash.pathname.replace(/\/+$/, '') || '/';
        const retryRes = await this.requestWithRetry(
          'MKCOL',
          noSlash,
          {},
          undefined,
          { signal, acceptedStatuses: [200, 201, 204, 301, 405, 409], allow409AsRetry: false }
        );
        if (
          retryRes.status === 200 ||
          retryRes.status === 201 ||
          retryRes.status === 204 ||
          retryRes.status === 301
        ) {
          return true;
        }
        if (retryRes.status === 405) {
          return false;
        }
        if (retryRes.status === 409) {
          if (await this.statAbsoluteFolder(targetWithSlash, signal).catch(() => false)) {
            return false;
          }
        }
      }
      throw new WebDavError(`409 Conflict creating folder "${labelForError}"`, {
        code: 409,
        method: 'MKCOL',
        path: labelForError,
        retryable: true,
      });
    }
    return false;
  }

  /**
   * Ensures `this.rootUrl` (including any missing `remoteFolder` or nested parent collections) exists.
   */
  async ensureRootFolder(signal?: AbortSignal): Promise<{ created: string[]; existed: boolean }> {
    if (this.rootEnsured) {
      return { created: [], existed: true };
    }

    const rootExists = await this.statAbsoluteFolder(this.rootUrl, signal);
    if (rootExists) {
      this.rootEnsured = true;
      return { created: [], existed: true };
    }

    const anchor = new URL(this.davBaseUrl.toString());
    const missingSegments: string[] = this.remoteFolder
      ? this.remoteFolder.split('/').filter(Boolean)
      : [];

    while (true) {
      const anchorExists = await this.statAbsoluteFolder(anchor, signal);
      if (anchorExists) break;

      const parts = anchor.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      if (parts.length <= 1) {
        throw new WebDavError(
          `404 Not Found (PROPFIND ${this.rootUrl.pathname}) — base URL "${this.davBaseUrl.pathname}" also returned 404. Verify your WebDAV Server URL.`,
          {
            code: 404,
            method: 'PROPFIND',
            path: this.rootUrl.pathname,
            retryable: false,
          }
        );
      }

      const lastEnc = parts.pop()!;
      missingSegments.unshift(safeDecodeURIComponent(lastEnc));
      anchor.pathname = `/${parts.join('/')}/`;
    }

    const created: string[] = [];
    let accumPath = anchor.pathname.replace(/\/+$/, '');
    let accumLabel = '';
    for (const seg of missingSegments) {
      accumPath = `${accumPath}/${encodeURIComponent(seg)}`;
      accumLabel = accumLabel ? `${accumLabel}/${seg}` : seg;
      const stepUrl = new URL(anchor.toString());
      stepUrl.pathname = `${accumPath}/`;
      const didCreate = await this.mkcolAbsoluteFolder(stepUrl, accumLabel, signal);
      if (didCreate) created.push(accumLabel);
    }

    this.rootEnsured = true;
    return { created, existed: false };
  }

  async mkdir(relDir: string, signal?: AbortSignal): Promise<void> {
    const safe = safeRelPath(relDir);
    if (safe === null) throw new WebDavError(`Unsafe directory path: ${relDir}`, { retryable: false });
    if (!safe) return;

    const existing = this.inflightMkcol.get(safe);
    if (existing) return existing;

    const task = (async () => {
      const target = this.buildUrl(safe, true);
      await this.mkcolAbsoluteFolder(target, safe, signal);
    })();

    this.inflightMkcol.set(safe, task);
    try {
      await task;
    } finally {
      this.inflightMkcol.delete(safe);
    }
  }

  /**
   * Segment-by-segment collection creation with inflight deduplication and graceful 405/409 handling.
   */
  async ensureCollectionPath(relDir: string, knownFolders?: Set<string>, signal?: AbortSignal): Promise<void> {
    const safe = safeRelPath(relDir);
    if (safe === null) throw new WebDavError(`Unsafe directory path: ${relDir}`, { retryable: false });
    if (!safe) return;

    if (!this.rootEnsured && this.remoteFolder.length > 0) {
      await this.ensureRootFolder(signal);
    }

    const parts = safe.split('/');
    let accum = '';
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      if (knownFolders?.has(accum)) continue;
      try {
        await this.mkdir(accum, signal);
        knownFolders?.add(accum);
      } catch (err) {
        if (err instanceof WebDavError && err.code === 409) {
          if (!this.rootEnsured) {
            await this.ensureRootFolder(signal);
            await this.mkdir(accum, signal);
            knownFolders?.add(accum);
            continue;
          }
          // Re-verify if a concurrent device/request just created it.
          await sleep(200 + Math.floor(Math.random() * 150), signal);
          try {
            const st = await this.statFolder(accum, signal);
            if (st?.isFolder) {
              knownFolders?.add(accum);
              continue;
            }
          } catch {
            // Fall through to throw original conflict
          }
        }
        throw err;
      }
    }
  }

  async delete(relPath: string, signal?: AbortSignal): Promise<void> {
    const target = this.buildUrl(relPath, false);
    await this.requestWithRetry('DELETE', target, {}, undefined, {
      signal,
      acceptedStatuses: [200, 204, 404],
    });
  }

  async getBuffer(relPath: string, signal?: AbortSignal): Promise<{ data: Buffer; etag: string | null }> {
    const target = this.buildUrl(relPath, false);
    const res = await this.requestWithRetry('GET', target, {}, undefined, { signal });
    const etag = cleanEtag(
      (res.headers['oc-etag'] as string | undefined) ?? (res.headers.etag as string | undefined)
    );
    if (etag) this.capabilities.supportsEtag = true;
    return { data: res.body, etag };
  }

  async putBuffer(
    relPath: string,
    data: Buffer,
    opts: UploadOptions = {}
  ): Promise<{ etag: string | null; fellBackFromConditional: boolean }> {
    const parent = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
    let fellBackFromConditional = false;
    let useConditional = Boolean((opts.ifMatch || opts.mustBeNew) && this.capabilities.supportsConditionalPut);

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
      };
      if (this.capabilities.supportsOcMTime && opts.mtimeMs && opts.mtimeMs > 0) {
        headers['X-OC-MTime'] = String(Math.floor(opts.mtimeMs / 1000));
      }
      if (useConditional) {
        if (opts.ifMatch) headers['If-Match'] = `"${opts.ifMatch}"`;
        else if (opts.mustBeNew) headers['If-None-Match'] = '*';
      }

      const target = this.buildUrl(relPath, false);
      try {
        const res = await this.requestWithRetry('PUT', target, headers, data, {
          signal: opts.signal,
          acceptedStatuses: [200, 201, 204],
          allow409AsRetry: false,
        });
        const etag = cleanEtag(
          (res.headers['oc-etag'] as string | undefined) ?? (res.headers.etag as string | undefined)
        );
        if (etag) this.capabilities.supportsEtag = true;
        return { etag, fellBackFromConditional };
      } catch (err) {
        if (!(err instanceof WebDavError)) throw err;

        // Server rejects conditional headers (common on minimal DAV / FileJump / Alist / Nginx)
        if (
          useConditional &&
          this.conditionalPutFallback &&
          (err.code === 400 || err.code === 405 || err.code === 501)
        ) {
          this.capabilities.supportsConditionalPut = false;
          useConditional = false;
          fellBackFromConditional = true;
          continue;
        }

        // FileJump/WebDAV 409 Conflict: missing parent collection or transient lock race.
        if (err.code === 409 && this.retryOn409 && attempt < this.maxRetries) {
          try {
            if (parent) {
              await this.ensureCollectionPath(parent, undefined, opts.signal);
            } else {
              await this.ensureRootFolder(opts.signal);
            }
          } catch {
            // Still retry after backoff below.
          }
          await sleep(this.computeBackoffMs(attempt), opts.signal);
          continue;
        }
        throw err;
      }
    }

    throw new WebDavError(`PUT failed after retries for ${relPath}`, { method: 'PUT', path: relPath });
  }

  /**
   * Streams a local file directly to WebDAV with exact Content-Length, fresh stream per retry,
   * 409 parent/lock auto-recovery, and conditional-header fallback.
   */
  async uploadFromFile(
    relPath: string,
    localFile: string,
    opts: UploadOptions = {}
  ): Promise<{ etag: string | null; size: number; fellBackFromConditional: boolean }> {
    const stat = fs.statSync(localFile);
    const parent = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
    let fellBackFromConditional = false;
    let useConditional = Boolean((opts.ifMatch || opts.mustBeNew) && this.capabilities.supportsConditionalPut);

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.applyPacing(opts.signal);
      try {
        const result = await this.streamUploadOnce(relPath, localFile, stat.size, {
          ...opts,
          ifMatch: useConditional ? opts.ifMatch : null,
          mustBeNew: useConditional ? opts.mustBeNew : false,
          mtimeMs: opts.mtimeMs ?? stat.mtimeMs,
        });
        return { etag: result.etag, size: stat.size, fellBackFromConditional };
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new WebDavError('Upload cancelled', { method: 'PUT', path: relPath, retryable: false });
        }
        if (!(err instanceof WebDavError)) throw err;

        if (
          useConditional &&
          this.conditionalPutFallback &&
          (err.code === 400 || err.code === 405 || err.code === 501)
        ) {
          this.capabilities.supportsConditionalPut = false;
          useConditional = false;
          fellBackFromConditional = true;
          continue;
        }

        if (err.code === 409 && this.retryOn409 && attempt < this.maxRetries) {
          try {
            if (parent) {
              await this.ensureCollectionPath(parent, undefined, opts.signal);
            } else {
              await this.ensureRootFolder(opts.signal);
            }
          } catch {
            // Retry after backoff anyway.
          }
          await sleep(this.computeBackoffMs(attempt), opts.signal);
          continue;
        }

        if (err.retryable && attempt < this.maxRetries) {
          await sleep(this.computeBackoffMs(attempt), opts.signal);
          continue;
        }
        throw err;
      }
    }
    throw new WebDavError(`Upload exhausted retries: ${relPath}`, { method: 'PUT', path: relPath });
  }

  private streamUploadOnce(
    relPath: string,
    localFile: string,
    totalSize: number,
    opts: UploadOptions
  ): Promise<{ etag: string | null }> {
    return new Promise((resolve, reject) => {
      const target = this.buildUrl(relPath, false);
      const lib = target.protocol === 'https:' ? https : http;
      const headers: Record<string, string> = {
        'User-Agent': this.userAgent,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(totalSize),
      };
      if (this.authHeader) headers.Authorization = this.authHeader;
      if (this.capabilities.supportsOcMTime && opts.mtimeMs && opts.mtimeMs > 0) {
        headers['X-OC-MTime'] = String(Math.floor(opts.mtimeMs / 1000));
      }
      if (opts.ifMatch) headers['If-Match'] = `"${opts.ifMatch}"`;
      else if (opts.mustBeNew) headers['If-None-Match'] = '*';

      let settled = false;
      const fileStream = fs.createReadStream(localFile);
      const fail = (err: WebDavError) => {
        if (settled) return;
        settled = true;
        cleanup();
        fileStream.destroy();
        reject(err);
      };

      const req = lib.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || undefined,
          path: target.pathname + target.search,
          method: 'PUT',
          headers,
          rejectUnauthorized: !this.allowInsecureTls,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            if (settled) return;
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              settled = true;
              cleanup();
              const etag = cleanEtag(
                (res.headers['oc-etag'] as string | undefined) ?? (res.headers.etag as string | undefined)
              );
              if (etag) this.capabilities.supportsEtag = true;
              resolve({ etag });
            } else {
              fail(
                new WebDavError(`${status} ${res.statusMessage ?? ''} (PUT ${relPath})`, {
                  code: status,
                  method: 'PUT',
                  path: relPath,
                  retryable: this.isRetryableStatus(status),
                })
              );
            }
          });
        }
      );

      // Large uploads reset idle timeout on every chunk written.
      req.setTimeout(this.idleTimeoutMs, () => {
        req.destroy(new Error(`Idle upload timeout after ${this.idleTimeoutMs}ms`));
      });

      const onAbort = () => req.destroy(new Error('Upload cancelled'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        opts.signal?.removeEventListener('abort', onAbort);
      };

      let sent = 0;
      fileStream.on('data', (chunk) => {
        sent += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        opts.onProgress?.({ bytesDone: sent, bytesTotal: totalSize });
      });
      fileStream.on('error', (e: NodeJS.ErrnoException) => {
        fail(
          new WebDavError(`Local read error during upload: ${e.message}`, {
            method: 'PUT',
            path: relPath,
            retryable: false,
          })
        );
      });
      req.on('error', (e: NodeJS.ErrnoException) => {
        const cancelled = opts.signal?.aborted === true;
        fail(
          new WebDavError(`PUT ${relPath} error: ${e.message}`, {
            method: 'PUT',
            path: relPath,
            retryable: !cancelled,
            networkCode: e.code,
          })
        );
      });

      fileStream.pipe(req);
    });
  }

  /**
   * Chunked, resumable streaming download into `<destFile>.part`, verifying total size + SHA-256
   * before atomic rename. Resumes cleanly across mid-transfer drops/timeouts when server supports
   * HTTP Range (`206 Partial Content`), and falls back seamlessly to single-stream on `200 OK`.
   */
  async downloadToFile(
    relPath: string,
    destFile: string,
    opts: DownloadOptions = {}
  ): Promise<{ size: number; sha256: string; resumedBytes: number; usedRanges: boolean }> {
    const dir = path.dirname(destFile);
    fs.mkdirSync(dir, { recursive: true });
    const partPath = `${destFile}.part`;
    const chunkSize = Math.max(64 * 1024, opts.chunkSizeBytes ?? this.chunkSizeBytes);

    let knownTotal = opts.expectedSize && opts.expectedSize > 0 ? opts.expectedSize : 0;
    let offset = 0;
    if (fs.existsSync(partPath)) {
      const existingSize = fs.statSync(partPath).size;
      if (knownTotal > 0 && existingSize > 0 && existingSize < knownTotal) {
        offset = existingSize;
      } else if (knownTotal > 0 && existingSize === knownTotal) {
        offset = existingSize;
      } else {
        fs.unlinkSync(partPath);
      }
    }
    const resumedBytes = offset;
    let usedRanges = false;
    let fallbackSingleStream = false;

    const finalize = async (): Promise<{
      size: number;
      sha256: string;
      resumedBytes: number;
      usedRanges: boolean;
    }> => {
      const finalStat = fs.statSync(partPath);
      if (knownTotal > 0 && finalStat.size !== knownTotal) {
        throw new WebDavError(
          `Incomplete download for ${relPath}: got ${finalStat.size} of ${knownTotal} bytes`,
          { method: 'GET', path: relPath, retryable: true }
        );
      }
      const hash = crypto.createHash('sha256');
      await new Promise<void>((resolve, reject) => {
        const s = fs.createReadStream(partPath);
        s.on('data', (c) => hash.update(c));
        s.on('error', reject);
        s.on('end', resolve);
      });
      renameWithWindowsRetry(partPath, destFile);
      return { size: finalStat.size, sha256: hash.digest('hex'), resumedBytes, usedRanges };
    };

    if (knownTotal > 0 && offset === knownTotal) {
      return finalize();
    }

    // Main chunked download loop
    while (true) {
      if (opts.signal?.aborted) {
        throw new WebDavError('Download cancelled', { method: 'GET', path: relPath, retryable: false });
      }

      const wantRange = !fallbackSingleStream && (knownTotal === 0 || knownTotal > chunkSize || offset > 0);
      const endByte = knownTotal > 0 ? Math.min(knownTotal - 1, offset + chunkSize - 1) : offset + chunkSize - 1;

      let chunkSucceeded = false;
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        await this.applyPacing(opts.signal);
        try {
          const outcome = await this.downloadChunkOnce(
            relPath,
            partPath,
            offset,
            wantRange ? `bytes=${offset}-${endByte}` : null,
            opts
          );

          if (outcome.totalSize > 0) {
            knownTotal = outcome.totalSize;
          }
          if (outcome.status === 206) {
            this.capabilities.supportsRangeGet = true;
            usedRanges = true;
            offset += outcome.bytesWritten;
          } else {
            // Server returned full 200 OK instead of 206 Partial Content
            fallbackSingleStream = true;
            offset = outcome.bytesWritten;
            if (knownTotal === 0) knownTotal = outcome.bytesWritten;
          }

          opts.onProgress?.({ bytesDone: offset, bytesTotal: knownTotal, resumedFrom: resumedBytes });
          chunkSucceeded = true;

          if (outcome.eof || (knownTotal > 0 && offset >= knownTotal)) {
            return finalize();
          }
          break;
        } catch (err) {
          if (opts.signal?.aborted) {
            throw new WebDavError('Download cancelled', { method: 'GET', path: relPath, retryable: false });
          }
          // Server returns 416 when offset is already >= remote size.
          if (err instanceof WebDavError && err.code === 416) {
            if (knownTotal > 0 && offset >= knownTotal) {
              return finalize();
            }
            // Stale .part file — reset and restart cleanly once.
            if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
            offset = 0;
            continue;
          }
          // Update offset from bytes flushed to .part so retries resume cleanly!
          if (!fallbackSingleStream && fs.existsSync(partPath)) {
            const diskBytes = fs.statSync(partPath).size;
            if (diskBytes > offset) offset = diskBytes;
          }
          if (err instanceof WebDavError && err.retryable && attempt < this.maxRetries) {
            await sleep(this.computeBackoffMs(attempt), opts.signal);
            continue;
          }
          throw err;
        }
      }

      if (!chunkSucceeded) {
        throw new WebDavError(`Download failed for ${relPath}`, { method: 'GET', path: relPath });
      }
    }
  }

  private downloadChunkOnce(
    relPath: string,
    partPath: string,
    offset: number,
    rangeHeader: string | null,
    opts: DownloadOptions
  ): Promise<{ status: number; bytesWritten: number; totalSize: number; eof: boolean }> {
    return new Promise((resolve, reject) => {
      const target = this.buildUrl(relPath, false);
      const lib = target.protocol === 'https:' ? https : http;
      const headers: Record<string, string> = {
        'User-Agent': this.userAgent,
      };
      if (this.authHeader) headers.Authorization = this.authHeader;
      if (rangeHeader) headers.Range = rangeHeader;

      let settled = false;
      let writeStream: fs.WriteStream | null = null;

      const fail = (err: WebDavError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (writeStream) writeStream.end();
        reject(err);
      };

      const req = lib.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || undefined,
          path: target.pathname + target.search,
          method: 'GET',
          headers,
          rejectUnauthorized: !this.allowInsecureTls,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200 && status !== 206) {
            res.resume();
            fail(
              new WebDavError(`${status} ${res.statusMessage ?? ''} (GET ${relPath})`, {
                code: status,
                method: 'GET',
                path: relPath,
                retryable: this.isRetryableStatus(status),
              })
            );
            return;
          }

          let totalSize = 0;
          if (status === 206) {
            const cr = res.headers['content-range'];
            const crStr = Array.isArray(cr) ? cr[0] : cr;
            const totalMatch = crStr?.match(/\/(\d+)\s*$/);
            if (totalMatch) totalSize = Number.parseInt(totalMatch[1], 10);
          } else {
            const cl = res.headers['content-length'];
            const clStr = Array.isArray(cl) ? cl[0] : cl;
            if (clStr) {
              const parsed = Number.parseInt(clStr, 10);
              if (Number.isFinite(parsed) && parsed >= 0) totalSize = parsed;
            }
          }

          const flags = status === 206 && offset > 0 ? 'a' : 'w';
          writeStream = fs.createWriteStream(partPath, { flags });
          let bytesWritten = 0;

          writeStream.on('error', (e) => {
            res.destroy();
            fail(new WebDavError(`Disk write error: ${e.message}`, { method: 'GET', path: relPath, retryable: false }));
          });

          res.on('data', (chunk: Buffer) => {
            bytesWritten += chunk.length;
            if (!writeStream!.write(chunk)) {
              res.pause();
              writeStream!.once('drain', () => res.resume());
            }
          });

          res.on('aborted', () => {
            fail(
              new WebDavError(`Connection dropped mid-transfer (${relPath})`, {
                method: 'GET',
                path: relPath,
                retryable: true,
                networkCode: 'ECONNRESET',
              })
            );
          });

          res.on('error', (e: NodeJS.ErrnoException) => {
            fail(
              new WebDavError(`Stream error (${relPath}): ${e.message}`, {
                method: 'GET',
                path: relPath,
                retryable: true,
                networkCode: e.code,
              })
            );
          });

          res.on('end', () => {
            if (settled) return;
            // Detect premature end before Content-Length when server closed quietly
            const clHeader = res.headers['content-length'];
            const expectedChunk = clHeader ? Number.parseInt(String(clHeader), 10) : -1;
            if (expectedChunk > 0 && bytesWritten < expectedChunk) {
              fail(
                new WebDavError(
                  `Truncated chunk (${bytesWritten}/${expectedChunk} bytes) for ${relPath}`,
                  { method: 'GET', path: relPath, retryable: true, networkCode: 'ECONNRESET' }
                )
              );
              return;
            }
            writeStream!.end(() => {
              if (settled) return;
              settled = true;
              cleanup();
              resolve({
                status,
                bytesWritten,
                totalSize,
                eof: status === 200 || (totalSize > 0 && offset + bytesWritten >= totalSize),
              });
            });
          });
        }
      );

      req.setTimeout(this.idleTimeoutMs, () => {
        req.destroy(new Error(`Idle download timeout after ${this.idleTimeoutMs}ms`));
      });

      const onAbort = () => req.destroy(new Error('Download cancelled'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        opts.signal?.removeEventListener('abort', onAbort);
      };

      req.on('error', (e: NodeJS.ErrnoException) => {
        const cancelled = opts.signal?.aborted === true;
        fail(
          new WebDavError(`GET ${relPath} error: ${e.message}`, {
            method: 'GET',
            path: relPath,
            retryable: !cancelled,
            networkCode: e.code,
          })
        );
      });

      req.end();
    });
  }

  /**
   * 6-step non-destructive WebDAV diagnostics probe reporting server quirks (including FileJump 409 / Range / ETag).
   */
  async runDiagnostics(signal?: AbortSignal): Promise<WebDavDiagnosticsResult> {
    const steps: WebDavDiagnosticStep[] = [];
    let serverHeader: string | null = null;
    const probeFolder = `.librera-desktop-probe-${crypto.randomBytes(3).toString('hex')}`;
    const probeFile = `${probeFolder}/probe.txt`;

    const runStep = async (step: number, name: string, fn: () => Promise<{ status?: 'pass' | 'warn'; detail: string }>) => {
      const start = Date.now();
      try {
        const res = await fn();
        steps.push({ step, name, status: res.status ?? 'pass', durationMs: Date.now() - start, detail: res.detail });
        return true;
      } catch (err) {
        steps.push({
          step,
          name,
          status: 'fail',
          durationMs: Date.now() - start,
          detail: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    };

    // Step 1: URL & TLS / OPTIONS
    const s1 = await runStep(1, 'URL, TLS & OPTIONS', async () => {
      const res = await this.options('', signal);
      serverHeader = (res.headers.server as string | undefined) ?? null;
      return {
        detail: `Connected to ${this.rootUrl.origin}${this.rootUrl.pathname} (HTTP ${res.status}${serverHeader ? `, Server: ${serverHeader}` : ''})`,
      };
    });

    if (s1) {
      // Step 2: Auth & Root PROPFIND (Depth 0)
      const s2 = await runStep(2, 'Auth & Root PROPFIND (Depth 0)', async () => {
        try {
          const entry = await this.statFolder('', signal);
          this.rootEnsured = true;
          return {
            detail: entry
              ? `Authenticated OK (isFolder=${entry.isFolder}, etag=${entry.etag ?? 'none'})`
              : 'PROPFIND returned empty entry list',
            status: entry ? 'pass' : 'warn',
          };
        } catch (err) {
          if (err instanceof WebDavError && err.code === 404) {
            const ensured = await this.ensureRootFolder(signal);
            const entry = await this.statFolder('', signal);
            return {
              detail: `Authenticated at ${this.davBaseUrl.pathname}; auto-created missing remote folder "${ensured.created.join(' -> ') || this.remoteFolder || this.rootUrl.pathname}" (isFolder=${entry?.isFolder ?? true}, etag=${entry?.etag ?? 'none'})`,
              status: 'warn',
            };
          }
          throw err;
        }
      });

      if (s2) {
        // Step 3: Direct Child Listing & XML Parser (Depth 1)
        await runStep(3, 'Listing & XML Parsing (Depth 1)', async () => {
          const children = await this.list('', signal);
          return {
            detail: `Parsed ${children.length} items (XML prefix: ${this.capabilities.xmlPrefixDetected}, slash redirect: ${this.capabilities.slashRedirected})`,
          };
        });

        // Step 4: MKCOL / 409 Handling
        const s4 = await runStep(4, 'Folder Creation (MKCOL / 409)', async () => {
          await this.ensureCollectionPath(probeFolder, undefined, signal);
          return {
            detail: this.capabilities.mkcolReturned409
              ? `Created ${probeFolder} (server returned 409; handled gracefully)`
              : `Created ${probeFolder} cleanly`,
            status: this.capabilities.mkcolReturned409 ? 'warn' : 'pass',
          };
        });

        if (s4) {
          // Step 5: Tiny Test File PUT + GET + Range + ETag check
          const payload = Buffer.from(`librera-desktop-probe:${Date.now()}:0123456789abcdef`, 'utf8');
          await runStep(5, 'PUT + GET + ETag / Range Probe', async () => {
            const putRes = await this.putBuffer(probeFile, payload, { mustBeNew: true, signal });
            const getRes = await this.getBuffer(probeFile, signal);
            if (!getRes.data.equals(payload)) {
              throw new Error('Round-trip payload mismatch on GET');
            }
            // Test tiny Range request to detect resumable chunk support
            try {
              const rangeRes = await this.requestWithRetry(
                'GET',
                this.buildUrl(probeFile, false),
                { Range: 'bytes=0-6' },
                undefined,
                { signal, acceptedStatuses: [200, 206] }
              );
              if (rangeRes.status === 206) this.capabilities.supportsRangeGet = true;
            } catch {
              this.capabilities.supportsRangeGet = false;
            }
            return {
              detail: `Round-trip OK (etag=${putRes.etag ?? 'none'}, conditionalPut=${this.capabilities.supportsConditionalPut}, rangeGet=${this.capabilities.supportsRangeGet})`,
              status: putRes.fellBackFromConditional ? 'warn' : 'pass',
            };
          });

          // Step 6: Cleanup DELETE
          await runStep(6, 'Probe Cleanup (DELETE)', async () => {
            await this.delete(probeFile, signal);
            await this.delete(probeFolder, signal);
            return { detail: `Removed ${probeFolder}` };
          });
        }
      }
    }

    const ok = steps.every((s) => s.status !== 'fail');
    return {
      ok,
      checkedAt: new Date().toISOString(),
      serverHeader,
      steps,
      capabilities: { ...this.capabilities },
    };
  }
}
