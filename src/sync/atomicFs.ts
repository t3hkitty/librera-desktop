import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Ensures targetPath resolves strictly inside rootDir (prevents path traversal and drive jumps).
 */
export function assertPathInside(rootDir: string, targetPath: string): string {
  if (!targetPath || targetPath.includes('\0')) {
    throw new Error(`Invalid path: ${String(targetPath)}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes allowed root directory: ${targetPath}`);
  }
  return resolvedTarget;
}

/**
 * Normalizes a Windows, Android (`internal-storage:/...`), or POSIX path to its filename basename,
 * matching Librera Reader's `ExtUtils.getFileName()` cross-device matching rule.
 */
export function normalizeBookKey(filePath: string): string {
  if (!filePath) return '';
  const cleaned = filePath
    .replace(/^internal-storage:/i, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

/**
 * Suffix-aware asset stem normalization (Pillar V Stem-Grouped Rendition Model).
 * Strips known rendition suffixes so `dune_print.pdf`, `dune.epub`, and `dune.md` bind to one card.
 */
export function computeAssetStem(fileName: string): string {
  const base = normalizeBookKey(fileName);
  const dotIdx = base.lastIndexOf('.');
  const withoutExt = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const stripped = withoutExt
    .replace(/(_thumb|_preview|_print|_300dpi|_web|_export|@2x)$/i, '')
    .trim();
  return (stripped || withoutExt).toLowerCase();
}

export function sanitizeSegment(input: string, fallback = 'default'): string {
  const cleaned = input
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function makeTempPath(filePath: string): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return `${filePath}.tmp.${process.pid}.${rand}`;
}

/**
 * Atomic flat-file write with `.bak` snapshot backup and temp-file rename.
 */
export function atomicWriteBuffer(filePath: string, data: Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = makeTempPath(filePath);
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, data);
      try {
        fs.fsyncSync(fd);
      } catch {
        // Some virtual filesystems do not support fsync on regular handles.
      }
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(filePath)) {
      const bakPath = `${filePath}.bak`;
      try {
        fs.copyFileSync(filePath, bakPath);
      } catch {
        // Best-effort backup snapshot; never block primary atomic rename.
      }
    }
    renameWithWindowsRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function atomicWriteText(filePath: string, content: string): void {
  atomicWriteBuffer(filePath, Buffer.from(content, 'utf8'));
}

export function atomicWriteJson(filePath: string, value: unknown, pretty = true): void {
  const content = pretty ? JSON.stringify(value, null, 2) + '\n' : JSON.stringify(value);
  atomicWriteText(filePath, content);
}

/**
 * Windows antivirus/indexers can briefly hold a handle during rename; retry a few times.
 */
export function renameWithWindowsRetry(srcPath: string, dstPath: string, maxAttempts = 5): void {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < maxAttempts) {
        const waitMs = attempt * 40;
        const end = Date.now() + waitMs;
        while (Date.now() < end) {
          // Short synchronous backoff only for transient Windows file locks.
        }
        continue;
      }
      throw err;
    }
  }
}

/**
 * Reads JSON safely: strips UTF-8 BOM, and automatically falls back to `<file>.bak`
 * if the primary file is truncated or corrupted.
 */
export function readJsonSafe<T>(filePath: string, fallback: T): T {
  const tryParse = (candidate: string): { ok: true; data: T } | { ok: false } => {
    if (!fs.existsSync(candidate)) return { ok: false };
    try {
      const raw = stripBom(fs.readFileSync(candidate, 'utf8')).trim();
      if (!raw) return { ok: false };
      return { ok: true, data: JSON.parse(raw) as T };
    } catch {
      return { ok: false };
    }
  };

  const primary = tryParse(filePath);
  if (primary.ok) return primary.data;

  const backup = tryParse(`${filePath}.bak`);
  if (backup.ok) return backup.data;

  return fallback;
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function sha256Buffer(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function fileStatSafe(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Operation cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Operation cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
