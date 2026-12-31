import fs from 'node:fs';
import path from 'node:path';
import type {
  RemoteCatalogCache,
  SyncLogEvent,
  SyncMode,
  SyncResult,
  WebDavAccountConfig,
  WebDavEntry,
} from '../shared/types';
import { atomicWriteJson, readJsonSafe, sha256File, sleep } from './atomicFs';
import { DEVICE_PREFIX, LibreraProfileStore, PROFILE_PREFIX } from './libreraSchema';
import { WebDavClient, WebDavError, joinRelPath, safeRelPath } from './webdavClient';

const STATE_FILE = 'webdav-sync-state.json';
const CATALOG_CACHE_FILE = 'remote-catalog-cache.json';

interface SyncedFileState {
  etag: string | null;
  remoteSize: number;
  remoteModified: number;
  localSize: number;
  localModified: number;
  localHash: string;
}

interface SyncStateDoc {
  accountKey: string;
  updatedAt: string;
  files: Record<string, SyncedFileState>;
}

export interface WebDavSyncOptions {
  account: WebDavAccountConfig;
  store: LibreraProfileStore;
  userDataDir: string;
  mode?: SyncMode;
  concurrency?: number;
  signal?: AbortSignal;
  onEvent?: (evt: SyncLogEvent) => void;
}

export function makeAccountKey(account: WebDavAccountConfig, syncRootDir: string): string {
  const cleanUrl = account.baseUrl.trim().replace(/\/+$/, '');
  const cleanFolder = (account.remoteFolder || '').trim().replace(/^\/+|\/+$/g, '');
  return `${cleanUrl}/${cleanFolder}|${account.username}|${path.resolve(syncRootDir)}`;
}

export function loadRemoteCatalogCache(userDataDir: string, expectedAccountKey?: string): RemoteCatalogCache {
  const fp = path.join(userDataDir, CATALOG_CACHE_FILE);
  const empty: RemoteCatalogCache = {
    accountKey: expectedAccountKey ?? '',
    updatedAt: '',
    pendingFolders: ['Books'],
    scannedFolders: [],
    books: [],
    complete: false,
  };
  const loaded = readJsonSafe<RemoteCatalogCache>(fp, empty);
  if (expectedAccountKey && loaded.accountKey && loaded.accountKey !== expectedAccountKey) {
    return empty;
  }
  return loaded;
}

export function saveRemoteCatalogCache(userDataDir: string, cache: RemoteCatalogCache): void {
  atomicWriteJson(path.join(userDataDir, CATALOG_CACHE_FILE), cache);
}

function conflictCopyName(relPath: string, deviceId: string, tsMs: number): string {
  const dateTag = new Date(tsMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dev = deviceId.replace(/^device\./, '').slice(0, 18);
  const slashIdx = relPath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? relPath.slice(0, slashIdx) : '';
  const base = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';
  const copyBase = `${stem} (conflict ${dev} ${dateTag})${ext}`;
  return dir ? `${dir}/${copyBase}` : copyBase;
}

function emit(
  onEvent: ((evt: SyncLogEvent) => void) | undefined,
  level: SyncLogEvent['level'],
  stage: string,
  message: string,
  extra: Partial<SyncLogEvent> = {}
): void {
  onEvent?.({
    ts: new Date().toISOString(),
    level,
    stage,
    message,
    ...extra,
  });
}

async function runBounded<T>(
  items: T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, Math.min(4, concurrency));
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      if (signal?.aborted) return;
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export class WebDavSyncEngine {
  private active = false;

  isRunning(): boolean {
    return this.active;
  }

  private loadState(userDataDir: string, accountKey: string): SyncStateDoc {
    const fp = path.join(userDataDir, STATE_FILE);
    const empty: SyncStateDoc = { accountKey, updatedAt: '', files: {} };
    const loaded = readJsonSafe<SyncStateDoc>(fp, empty);
    if (loaded.accountKey !== accountKey) {
      // Different account or local folder — start fresh (merge, never delete!).
      return empty;
    }
    return loaded;
  }

  private saveState(userDataDir: string, state: SyncStateDoc): void {
    state.updatedAt = new Date().toISOString();
    atomicWriteJson(path.join(userDataDir, STATE_FILE), state);
  }

  /**
   * Lists a single remote directory (lazy `Depth: 1` only — never recursive).
   */
  async listRemoteDirectory(account: WebDavAccountConfig, relPath = '', signal?: AbortSignal): Promise<WebDavEntry[]> {
    const client = WebDavClient.fromAccount(account);
    const safe = safeRelPath(relPath) ?? '';
    const items = await client.list(safe, signal);
    items.sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    return items;
  }

  /**
   * Cancellable, bounded-concurrency, paced BFS catalog indexer over `Books/` (or a chosen subfolder).
   * Checkpoints `remote-catalog-cache.json` after each batch so FileJump timeouts resume cleanly.
   * Never invoked automatically on startup!
   */
  async scanRemoteCatalogChunked(
    opts: WebDavSyncOptions & { rootSubFolder?: string; resume?: boolean; maxFoldersPerRun?: number }
  ): Promise<RemoteCatalogCache> {
    if (this.active) {
      throw new Error('Another WebDAV sync or scan is already running.');
    }
    this.active = true;
    const client = WebDavClient.fromAccount(opts.account);
    const accountKey = makeAccountKey(opts.account, opts.store.syncRootDir);
    const startFolder = safeRelPath(opts.rootSubFolder ?? 'Books') ?? 'Books';
    const maxFolders = opts.maxFoldersPerRun ?? 200;
    const concurrency = Math.max(1, Math.min(3, opts.concurrency ?? 2));

    let cache: RemoteCatalogCache =
      opts.resume
        ? loadRemoteCatalogCache(opts.userDataDir, accountKey)
        : {
            accountKey,
            updatedAt: '',
            pendingFolders: [startFolder],
            scannedFolders: [],
            books: [],
            complete: false,
          };

    if (cache.pendingFolders.length === 0 && !cache.complete) {
      cache.pendingFolders = [startFolder];
    }

    const seenFolders = new Set(cache.scannedFolders);
    const bookMap = new Map<string, WebDavEntry>();
    for (const b of cache.books) bookMap.set(b.path, b);

    let processed = 0;
    emit(opts.onEvent, 'info', 'catalog', `Starting chunked remote catalog scan at "${startFolder}" (Depth 1 per folder)...`);

    try {
      while (cache.pendingFolders.length > 0 && processed < maxFolders) {
        if (opts.signal?.aborted) {
          emit(opts.onEvent, 'warn', 'catalog', 'Catalog scan paused/cancelled. Progress checkpointed.');
          break;
        }
        const batch = cache.pendingFolders.splice(0, concurrency);
        await runBounded(batch, concurrency, opts.signal, async (folder) => {
          if (seenFolders.has(folder)) return;
          try {
            const entries = await client.list(folder, opts.signal);
            seenFolders.add(folder);
            processed += 1;
            for (const entry of entries) {
              if (entry.isFolder) {
                if (
                  !entry.name.startsWith('.') &&
                  !entry.path.startsWith(PROFILE_PREFIX) &&
                  !seenFolders.has(entry.path) &&
                  !cache.pendingFolders.includes(entry.path)
                ) {
                  cache.pendingFolders.push(entry.path);
                }
              } else {
                bookMap.set(entry.path, entry);
              }
            }
            emit(opts.onEvent, 'info', 'catalog', `Indexed ${folder || '/'} (${entries.length} items)`, {
              path: folder,
              filesDone: bookMap.size,
            });
          } catch (err) {
            if (err instanceof WebDavError && err.code === 404) {
              seenFolders.add(folder);
              emit(opts.onEvent, 'warn', 'catalog', `Remote folder "${folder}" does not exist yet.`);
            } else {
              // Put back into pending so user can resume later without losing place!
              cache.pendingFolders.unshift(folder);
              emit(
                opts.onEvent,
                'warn',
                'catalog',
                `Skipped "${folder}" after error: ${err instanceof Error ? err.message : String(err)} (checkpoint saved)`
              );
              throw err;
            }
          }
        });

        cache.scannedFolders = Array.from(seenFolders);
        cache.books = Array.from(bookMap.values());
        cache.updatedAt = new Date().toISOString();
        cache.complete = cache.pendingFolders.length === 0;
        saveRemoteCatalogCache(opts.userDataDir, cache);
      }
      if (cache.complete) {
        emit(opts.onEvent, 'success', 'catalog', `Remote catalog complete: ${cache.books.length} file(s) cached.`);
      }
      return cache;
    } finally {
      this.active = false;
    }
  }

  /**
   * Lists remote files ONLY inside `profile.<name>/` (targeted Depth: 1 per device folder).
   * Never touches `Books/`.
   */
  private async listRemoteProfileFiles(
    client: WebDavClient,
    profileRelFolder: string,
    signal?: AbortSignal
  ): Promise<Map<string, WebDavEntry>> {
    const files = new Map<string, WebDavEntry>();
    let deviceDirs: WebDavEntry[];
    try {
      deviceDirs = await client.list(profileRelFolder, signal);
    } catch (err) {
      if (err instanceof WebDavError && err.code === 404) {
        return files;
      }
      throw err;
    }

    for (const d of deviceDirs) {
      if (!d.isFolder || !d.name.startsWith(DEVICE_PREFIX)) continue;
      try {
        const children = await client.list(d.path, signal);
        for (const c of children) {
          if (!c.isFolder) files.set(c.path, c);
        }
      } catch (err) {
        if (err instanceof WebDavError && err.code === 404) continue;
        throw err;
      }
    }
    return files;
  }

  private collectLocalFiles(localRoot: string, relBase: string): Map<string, { fullPath: string; size: number; modified: number }> {
    const out = new Map<string, { fullPath: string; size: number; modified: number }>();
    const startDir = relBase ? path.join(localRoot, relBase) : localRoot;
    if (!fs.existsSync(startDir)) return out;

    const walk = (dir: string, relPrefix: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.endsWith('.bak') || entry.name.endsWith('.part') || entry.name.includes('.tmp.')) {
          continue;
        }
        const full = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          const st = fs.statSync(full);
          out.set(rel, { fullPath: full, size: st.size, modified: st.mtimeMs });
        }
      }
    };
    walk(startDir, relBase);
    return out;
  }

  private async listRemoteTreeBounded(
    client: WebDavClient,
    relBase: string,
    concurrency: number,
    signal?: AbortSignal
  ): Promise<Map<string, WebDavEntry>> {
    const out = new Map<string, WebDavEntry>();
    const queue = [relBase];
    const visited = new Set<string>();

    while (queue.length > 0) {
      if (signal?.aborted) break;
      const batch = queue.splice(0, concurrency);
      await runBounded(batch, concurrency, signal, async (folder) => {
        if (visited.has(folder)) return;
        visited.add(folder);
        let children: WebDavEntry[];
        try {
          children = await client.list(folder, signal);
        } catch (err) {
          if (err instanceof WebDavError && err.code === 404) return;
          throw err;
        }
        for (const c of children) {
          if (c.isFolder) {
            if (!c.name.startsWith('.') && !visited.has(c.path)) queue.push(c.path);
          } else {
            out.set(c.path, c);
          }
        }
      });
    }
    return out;
  }

  /**
   * Main crash-proof sync entry point.
   * - `metadata-first` (default): syncs ONLY `profile.<name>/device.<ID>/` JSON files via targeted Depth: 1.
   *   Zero recursive crawls of `Books/`!
   * - `full-mirror`: 3-way sync of both `profile.<name>/` and `Books/` with conflict-copy preservation.
   */
  async runSync(opts: WebDavSyncOptions): Promise<SyncResult> {
    if (this.active) {
      throw new Error('Another WebDAV sync is already in progress.');
    }
    this.active = true;
    const mode: SyncMode = opts.mode ?? 'metadata-first';
    const startedAt = new Date().toISOString();
    const concurrency = Math.max(1, Math.min(3, opts.concurrency ?? 2));
    const result: SyncResult = {
      ok: false,
      mode,
      startedAt,
      finishedAt: '',
      downloadedCount: 0,
      uploadedCount: 0,
      deletedLocalCount: 0,
      deletedRemoteCount: 0,
      conflictCount: 0,
      errorCount: 0,
      cancelled: false,
      summary: '',
      errors: [],
    };

    const client = WebDavClient.fromAccount(opts.account);
    const knownFolders = new Set<string>();
    const profileRelFolder = `${PROFILE_PREFIX}${opts.store.profileName}`;
    const deviceRelFolder = joinRelPath(profileRelFolder, opts.store.deviceId);
    const accountKey = makeAccountKey(opts.account, opts.store.syncRootDir);
    const state = this.loadState(opts.userDataDir, accountKey);

    let seriousFailures = 0;
    let circuitOpen = false;
    const recordFailure = (relPath: string, err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      result.errorCount += 1;
      result.errors.push({ path: relPath, message: msg });
      emit(opts.onEvent, 'error', 'sync', `${relPath}: ${msg}`, { path: relPath });
      if (err instanceof WebDavError) {
        if (err.code === 401 || err.code === 403 || err.code === 429 || err.code === 507) {
          circuitOpen = true;
        } else if (err.code >= 500 || err.networkCode) {
          seriousFailures += 1;
        }
      } else {
        seriousFailures += 1;
      }
      if (seriousFailures >= 3) {
        circuitOpen = true;
        emit(opts.onEvent, 'warn', 'sync', 'Circuit breaker opened after 3 serious network/server failures.');
      }
    };

    try {
      opts.store.ensureDirs();
      emit(opts.onEvent, 'info', 'sync', `Starting ${mode} sync for profile "${opts.store.profileName}"...`);

      // Ensure remote Librera root (remoteFolder) + profile.<name>/device.<ID>/ exist (handles 404/405/409 gracefully)
      const rootInit = await client.ensureRootFolder(opts.signal);
      if (rootInit.created.length > 0) {
        emit(opts.onEvent, 'info', 'sync', `Created missing remote folder(s): ${rootInit.created.join(' -> ')}`);
      }
      await client.ensureCollectionPath(deviceRelFolder, knownFolders, opts.signal);

      // Build remote & local maps
      const remoteFiles = await this.listRemoteProfileFiles(client, profileRelFolder, opts.signal);
      const localFiles = this.collectLocalFiles(opts.store.syncRootDir, profileRelFolder);

      if (mode === 'full-mirror') {
        await client.ensureCollectionPath('Books', knownFolders, opts.signal);
        const remoteBooks = await this.listRemoteTreeBounded(client, 'Books', concurrency, opts.signal);
        for (const [k, v] of remoteBooks.entries()) remoteFiles.set(k, v);
        const localBooks = this.collectLocalFiles(opts.store.syncRootDir, 'Books');
        for (const [k, v] of localBooks.entries()) localFiles.set(k, v);
      }

      const allPaths = Array.from(new Set([...remoteFiles.keys(), ...localFiles.keys(), ...Object.keys(state.files)])).filter(
        (p) => (mode === 'full-mirror' ? p.startsWith(`${profileRelFolder}/`) || p.startsWith('Books/') : p.startsWith(`${profileRelFolder}/`))
      );
      allPaths.sort();

      const downloads: string[] = [];
      const uploads: string[] = [];
      const conflicts: string[] = [];
      const localDeletes: string[] = [];
      const remoteDeletes: string[] = [];

      const isAppFile = (rel: string) => rel.startsWith(`${PROFILE_PREFIX}`);

      for (const rel of allPaths) {
        const l = localFiles.get(rel);
        const r = remoteFiles.get(rel);
        const prev = state.files[rel];

        if (!prev) {
          if (l && r) {
            if (l.size === r.size && Math.abs(l.modified - r.modified) < 2000) {
              const hash = await sha256File(l.fullPath);
              state.files[rel] = {
                etag: r.etag,
                remoteSize: r.size,
                remoteModified: r.modified,
                localSize: l.size,
                localModified: l.modified,
                localHash: hash,
              };
            } else if (r.modified > l.modified + 1000) {
              downloads.push(rel);
            } else if (l.modified > r.modified + 1000) {
              uploads.push(rel);
            } else if (isAppFile(rel)) {
              downloads.push(rel);
            } else {
              conflicts.push(rel);
            }
          } else if (l) {
            uploads.push(rel);
          } else if (r) {
            downloads.push(rel);
          }
          continue;
        }

        // Previously synced — 3-way diff
        if (l && r) {
          const localHashChanged =
            l.size !== prev.localSize ||
            (Math.abs(l.modified - prev.localModified) > 10 && (await sha256File(l.fullPath)) !== prev.localHash);
          const remoteChanged =
            prev.etag && r.etag
              ? r.etag !== prev.etag
              : r.size !== prev.remoteSize || Math.abs(r.modified - prev.remoteModified) > 1000;

          if (localHashChanged && remoteChanged) {
            if (isAppFile(rel)) {
              if (r.modified >= l.modified) downloads.push(rel);
              else uploads.push(rel);
            } else {
              conflicts.push(rel);
            }
          } else if (localHashChanged) {
            uploads.push(rel);
          } else if (remoteChanged) {
            downloads.push(rel);
          }
        } else if (l && !r) {
          const localChanged =
            l.size !== prev.localSize ||
            (Math.abs(l.modified - prev.localModified) > 10 && (await sha256File(l.fullPath)) !== prev.localHash);
          if (localChanged) uploads.push(rel);
          else localDeletes.push(rel);
        } else if (!l && r) {
          const remoteChanged =
            prev.etag && r.etag
              ? r.etag !== prev.etag
              : r.size !== prev.remoteSize || Math.abs(r.modified - prev.remoteModified) > 1000;
          if (remoteChanged) downloads.push(rel);
          else remoteDeletes.push(rel);
        } else {
          delete state.files[rel];
        }
      }

      // Downloads (chunked resumable into `.part`, atomic rename)
      await runBounded(downloads, concurrency, opts.signal, async (rel) => {
        if (circuitOpen || opts.signal?.aborted) return;
        const r = remoteFiles.get(rel);
        if (!r) return;
        const destPath = path.join(opts.store.syncRootDir, ...rel.split('/'));
        try {
          emit(opts.onEvent, 'info', 'download', `Downloading ${rel}`, { path: rel, bytesTotal: r.size });
          const dl = await client.downloadToFile(rel, destPath, {
            expectedSize: r.size,
            signal: opts.signal,
            onProgress: (p) =>
              emit(opts.onEvent, 'info', 'download', `Downloading ${rel}`, {
                path: rel,
                bytesDone: p.bytesDone,
                bytesTotal: p.bytesTotal,
              }),
          });
          if (r.modified > 0) {
            try {
              const dt = new Date(r.modified);
              fs.utimesSync(destPath, dt, dt);
            } catch {
              // Ignore utimes errors on virtual FS
            }
          }
          const st = fs.statSync(destPath);
          state.files[rel] = {
            etag: r.etag,
            remoteSize: r.size || dl.size,
            remoteModified: r.modified || st.mtimeMs,
            localSize: st.size,
            localModified: st.mtimeMs,
            localHash: dl.sha256,
          };
          result.downloadedCount += 1;
        } catch (err) {
          recordFailure(rel, err);
        }
      });

      // Book conflicts: preserve both copies (matching WebDavSync.keepBoth)
      for (const rel of conflicts) {
        if (circuitOpen || opts.signal?.aborted) break;
        const r = remoteFiles.get(rel);
        const l = localFiles.get(rel);
        if (!r || !l) continue;
        try {
          const tempRemote = `${l.fullPath}.remote.part`;
          const dl = await client.downloadToFile(rel, tempRemote, { expectedSize: r.size, signal: opts.signal });
          const localHash = await sha256File(l.fullPath);
          if (dl.sha256 === localHash) {
            fs.unlinkSync(tempRemote);
            state.files[rel] = {
              etag: r.etag,
              remoteSize: r.size,
              remoteModified: r.modified,
              localSize: l.size,
              localModified: l.modified,
              localHash,
            };
            continue;
          }
          const serverWins = r.modified >= l.modified;
          const copyRel = conflictCopyName(rel, opts.store.deviceId, serverWins ? l.modified : r.modified);
          const copyFull = path.join(opts.store.syncRootDir, ...copyRel.split('/'));
          fs.mkdirSync(path.dirname(copyFull), { recursive: true });
          if (serverWins) {
            fs.renameSync(l.fullPath, copyFull);
            fs.renameSync(tempRemote, l.fullPath);
            const st = fs.statSync(l.fullPath);
            state.files[rel] = {
              etag: r.etag,
              remoteSize: r.size,
              remoteModified: r.modified,
              localSize: st.size,
              localModified: st.mtimeMs,
              localHash: dl.sha256,
            };
          } else {
            fs.renameSync(tempRemote, copyFull);
            uploads.push(rel);
          }
          result.conflictCount += 1;
          emit(opts.onEvent, 'warn', 'conflict', `Conflict preserved both copies: ${copyRel}`, { path: rel });
        } catch (err) {
          recordFailure(rel, err);
        }
      }

      // Local deletes (only in full-mirror or explicit sibling removal)
      for (const rel of localDeletes) {
        if (circuitOpen || opts.signal?.aborted) break;
        const l = localFiles.get(rel);
        if (!l) continue;
        try {
          fs.unlinkSync(l.fullPath);
          delete state.files[rel];
          result.deletedLocalCount += 1;
          emit(opts.onEvent, 'info', 'delete', `Removed locally deleted file: ${rel}`, { path: rel });
        } catch (err) {
          recordFailure(rel, err);
        }
      }

      // Remote deletes
      for (const rel of remoteDeletes) {
        if (circuitOpen || opts.signal?.aborted) break;
        try {
          await client.delete(rel, opts.signal);
          delete state.files[rel];
          result.deletedRemoteCount += 1;
          emit(opts.onEvent, 'info', 'delete', `Removed remotely deleted file: ${rel}`, { path: rel });
        } catch (err) {
          recordFailure(rel, err);
        }
      }

      // Uploads (streaming with 409 auto-recovery & conditional header fallback)
      for (const rel of uploads) {
        if (circuitOpen || opts.signal?.aborted) break;
        const l = localFiles.get(rel);
        if (!l) continue;
        const prev = state.files[rel];
        const parentDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        try {
          if (parentDir) {
            await client.ensureCollectionPath(parentDir, knownFolders, opts.signal);
          }
          emit(opts.onEvent, 'info', 'upload', `Uploading ${rel}`, { path: rel, bytesTotal: l.size });
          const up = await client.uploadFromFile(rel, l.fullPath, {
            ifMatch: prev?.etag ?? null,
            mustBeNew: !prev && !remoteFiles.has(rel),
            mtimeMs: l.modified,
            signal: opts.signal,
            onProgress: (p) =>
              emit(opts.onEvent, 'info', 'upload', `Uploading ${rel}`, {
                path: rel,
                bytesDone: p.bytesDone,
                bytesTotal: p.bytesTotal,
              }),
          });
          const hash = await sha256File(l.fullPath);
          state.files[rel] = {
            etag: up.etag ?? null,
            remoteSize: up.size,
            remoteModified: l.modified,
            localSize: l.size,
            localModified: l.modified,
            localHash: hash,
          };
          result.uploadedCount += 1;
        } catch (err) {
          // If conditional PUT returned 412 (another device updated file mid-sync), retry once only for app files
          if (err instanceof WebDavError && err.code === 412 && isAppFile(rel)) {
            await sleep(250, opts.signal);
            try {
              const up = await client.uploadFromFile(rel, l.fullPath, {
                mtimeMs: l.modified,
                signal: opts.signal,
              });
              const hash = await sha256File(l.fullPath);
              state.files[rel] = {
                etag: up.etag ?? null,
                remoteSize: up.size,
                remoteModified: l.modified,
                localSize: l.size,
                localModified: l.modified,
                localHash: hash,
              };
              result.uploadedCount += 1;
              continue;
            } catch (retryErr) {
              recordFailure(rel, retryErr);
              continue;
            }
          }
          recordFailure(rel, err);
        }
      }

      result.cancelled = Boolean(opts.signal?.aborted);
      result.ok = !result.cancelled && result.errorCount === 0;
      result.summary = result.cancelled
        ? 'Sync cancelled (partial progress saved).'
        : `↓${result.downloadedCount} ↑${result.uploadedCount} conflicts:${result.conflictCount} errors:${result.errorCount}`;
      emit(opts.onEvent, result.ok ? 'success' : 'warn', 'sync', `Sync finished: ${result.summary}`);
      return result;
    } catch (err) {
      result.cancelled = Boolean(opts.signal?.aborted);
      const msg = err instanceof Error ? err.message : String(err);
      if (!result.cancelled) {
        result.errorCount += 1;
        result.errors.push({ path: '', message: msg });
      }
      result.summary = result.cancelled ? 'Sync cancelled.' : `Sync failed: ${msg}`;
      emit(opts.onEvent, result.cancelled ? 'warn' : 'error', 'sync', result.summary);
      return result;
    } finally {
      result.finishedAt = new Date().toISOString();
      this.saveState(opts.userDataDir, state);
      this.active = false;
    }
  }

  /**
   * Streams a single remote book into `<syncRoot>/Books/` using chunked Range resume + atomic rename.
   */
  async downloadRemoteBook(opts: {
    account: WebDavAccountConfig;
    store: LibreraProfileStore;
    remoteRelPath: string;
    expectedSize?: number;
    signal?: AbortSignal;
    onEvent?: (evt: SyncLogEvent) => void;
  }): Promise<{ localPath: string; size: number; sha256: string; resumedBytes: number; usedRanges: boolean }> {
    const safe = safeRelPath(opts.remoteRelPath);
    if (!safe) throw new Error(`Invalid remote book path: ${opts.remoteRelPath}`);
    const fileName = safe.includes('/') ? safe.slice(safe.lastIndexOf('/') + 1) : safe;
    const relTarget = safe.startsWith('Books/') ? safe : `Books/${fileName}`;
    const destPath = path.join(opts.store.syncRootDir, ...relTarget.split('/'));
    const client = WebDavClient.fromAccount(opts.account);

    emit(opts.onEvent, 'info', 'download', `Downloading book "${fileName}"...`, {
      path: safe,
      bytesTotal: opts.expectedSize,
    });
    const res = await client.downloadToFile(safe, destPath, {
      expectedSize: opts.expectedSize,
      signal: opts.signal,
      onProgress: (p) =>
        emit(opts.onEvent, 'info', 'download', `Downloading "${fileName}"...`, {
          path: safe,
          bytesDone: p.bytesDone,
          bytesTotal: p.bytesTotal,
        }),
    });
    emit(opts.onEvent, 'success', 'download', `Downloaded "${fileName}" (${res.size} bytes)`, {
      path: safe,
      bytesDone: res.size,
      bytesTotal: res.size,
    });
    return { localPath: destPath, ...res };
  }

  /**
   * Ensures a local book is inside `<syncRoot>/Books/` (copying if outside) and streams it to WebDAV.
   */
  async uploadLocalBook(opts: {
    account: WebDavAccountConfig;
    store: LibreraProfileStore;
    localFilePath: string;
    signal?: AbortSignal;
    onEvent?: (evt: SyncLogEvent) => void;
  }): Promise<{ remoteRelPath: string; size: number }> {
    opts.store.ensureDirs();
    const fileName = path.basename(opts.localFilePath);
    const localDest = path.join(opts.store.booksDir, fileName);
    if (path.resolve(opts.localFilePath) !== path.resolve(localDest)) {
      fs.copyFileSync(opts.localFilePath, localDest);
    }
    const relTarget = `Books/${fileName}`;
    const client = WebDavClient.fromAccount(opts.account);
    await client.ensureRootFolder(opts.signal);
    await client.ensureCollectionPath('Books', undefined, opts.signal);
    const st = fs.statSync(localDest);
    emit(opts.onEvent, 'info', 'upload', `Uploading "${fileName}" to ${relTarget}...`, {
      path: relTarget,
      bytesTotal: st.size,
    });
    const up = await client.uploadFromFile(relTarget, localDest, {
      mtimeMs: st.mtimeMs,
      signal: opts.signal,
      onProgress: (p) =>
        emit(opts.onEvent, 'info', 'upload', `Uploading "${fileName}"...`, {
          path: relTarget,
          bytesDone: p.bytesDone,
          bytesTotal: p.bytesTotal,
        }),
    });
    emit(opts.onEvent, 'success', 'upload', `Uploaded "${fileName}" (${up.size} bytes)`, {
      path: relTarget,
      bytesDone: up.size,
      bytesTotal: up.size,
    });
    return { remoteRelPath: relTarget, size: up.size };
  }
}
