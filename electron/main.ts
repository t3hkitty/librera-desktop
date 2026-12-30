import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } from 'electron';
import type {
  AppConfig,
  BookMetadataOverride,
  LibreraAnnotation,
  LibreraBookmark,
  LibreraProgressEntry,
  SyncLogEvent,
  WebDavAccountConfig,
  WebDavAccountPublic,
} from '../src/shared/types';
import { assertPathInside, atomicWriteJson, normalizeBookKey, readJsonSafe } from '../src/sync/atomicFs';
import {
  defaultWindowsDeviceId,
  exportAnymdSidecar,
  LibreraProfileStore,
  normalizeDeviceId,
} from '../src/sync/libreraSchema';
import { loadLibraryIndexCache, saveMetadataOverride, scanLibrary } from '../src/sync/libraryScanner';
import { importKoodoBackupZip, importKoodoFromWebDav } from '../src/sync/koodoBridge';
import { WebDavClient } from '../src/sync/webdavClient';
import { loadRemoteCatalogCache, makeAccountKey, WebDavSyncEngine } from '../src/sync/webdavSync';

let mainWindow: BrowserWindow | null = null;
const syncEngine = new WebDavSyncEngine();
let currentAbort: AbortController | null = null;
let autoSyncTimer: NodeJS.Timeout | null = null;

// Uncaught guards so transient errors never kill the Windows desktop shell silently
process.on('uncaughtException', (err) => {
  console.error('[LibreraDesktop] Uncaught exception:', err);
  pushSyncEvent({
    ts: new Date().toISOString(),
    level: 'error',
    stage: 'runtime',
    message: `Unexpected error caught safely: ${err.message}`,
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('[LibreraDesktop] Unhandled rejection:', reason);
  pushSyncEvent({
    ts: new Date().toISOString(),
    level: 'error',
    stage: 'runtime',
    message: `Async error caught safely: ${reason instanceof Error ? reason.message : String(reason)}`,
  });
});

function getUserDataDir(): string {
  return app.getPath('userData');
}

function defaultConfig(): AppConfig {
  return {
    syncRootDir: path.join(app.getPath('documents'), 'Librera'),
    watchedFolders: [],
    profileName: 'Librera',
    deviceId: defaultWindowsDeviceId(),
    syncMode: 'metadata-first',
    autoSyncOnClose: true,
    autoSyncIntervalMin: 0,
    readerSettings: {
      theme: 'amber',
      fontSize: 18,
      lineHeight: 1.6,
      margin: 40,
      flow: 'paginated',
      columns: 1,
      pdfInvertNight: false,
    },
  };
}

function configPath(): string {
  return path.join(getUserDataDir(), 'config.json');
}

function accountPath(): string {
  return path.join(getUserDataDir(), 'webdav-account.json');
}

function loadConfig(): AppConfig {
  const def = defaultConfig();
  const raw = readJsonSafe<Partial<AppConfig>>(configPath(), {});
  return {
    ...def,
    ...raw,
    deviceId: normalizeDeviceId(raw.deviceId ?? def.deviceId),
    watchedFolders: Array.isArray(raw.watchedFolders) ? raw.watchedFolders.filter((p) => typeof p === 'string') : [],
    readerSettings: {
      ...def.readerSettings,
      ...(raw.readerSettings ?? {}),
    },
  };
}

function saveConfig(next: AppConfig): AppConfig {
  const normalized: AppConfig = {
    ...next,
    deviceId: normalizeDeviceId(next.deviceId),
  };
  atomicWriteJson(configPath(), normalized);
  restartAutoSyncTimer(normalized);
  return normalized;
}

interface StoredAccountFile extends Omit<WebDavAccountConfig, 'password'> {
  passwordEnc?: string;
  passwordPlain?: string;
}

function loadAccount(): WebDavAccountConfig | null {
  const raw = readJsonSafe<StoredAccountFile | null>(accountPath(), null);
  if (!raw || !raw.baseUrl) return null;
  let password = '';
  if (raw.passwordEnc && safeStorage.isEncryptionAvailable()) {
    try {
      password = safeStorage.decryptString(Buffer.from(raw.passwordEnc, 'base64'));
    } catch {
      password = '';
    }
  } else if (raw.passwordPlain) {
    password = raw.passwordPlain;
  }
  return {
    baseUrl: raw.baseUrl,
    remoteFolder: raw.remoteFolder ?? 'Librera',
    username: raw.username ?? '',
    password,
    allowInsecureTls: Boolean(raw.allowInsecureTls),
    timeoutMs: raw.timeoutMs ?? 30_000,
    idleTimeoutMs: raw.idleTimeoutMs ?? 25_000,
    maxRetries: raw.maxRetries ?? 4,
    chunkSizeBytes: raw.chunkSizeBytes ?? 2 * 1024 * 1024,
    requestDelayMs: raw.requestDelayMs ?? 150,
    retryOn409: raw.retryOn409 ?? true,
    conditionalPutFallback: raw.conditionalPutFallback ?? true,
    useFileJumpPreset: Boolean(raw.useFileJumpPreset),
  };
}

function toPublicAccount(account: WebDavAccountConfig | null): WebDavAccountPublic | null {
  if (!account) return null;
  const { password, ...rest } = account;
  return {
    ...rest,
    hasPassword: password.length > 0,
    passwordMasked: password.length > 0 ? '••••••••' : '',
  };
}

function saveAccount(incoming: Partial<WebDavAccountConfig>): WebDavAccountPublic {
  const existing = loadAccount();
  const merged: WebDavAccountConfig = {
    baseUrl: (incoming.baseUrl ?? existing?.baseUrl ?? '').trim(),
    remoteFolder: (incoming.remoteFolder ?? existing?.remoteFolder ?? 'Librera').trim().replace(/^\/+|\/+$/g, ''),
    username: incoming.username ?? existing?.username ?? '',
    password:
      incoming.password !== undefined && incoming.password !== ''
        ? incoming.password
        : existing?.password ?? '',
    allowInsecureTls: incoming.allowInsecureTls ?? existing?.allowInsecureTls ?? false,
    timeoutMs: incoming.timeoutMs ?? existing?.timeoutMs ?? 30_000,
    idleTimeoutMs: incoming.idleTimeoutMs ?? existing?.idleTimeoutMs ?? 25_000,
    maxRetries: incoming.maxRetries ?? existing?.maxRetries ?? 4,
    chunkSizeBytes: incoming.chunkSizeBytes ?? existing?.chunkSizeBytes ?? 2 * 1024 * 1024,
    requestDelayMs: incoming.requestDelayMs ?? existing?.requestDelayMs ?? 150,
    retryOn409: incoming.retryOn409 ?? existing?.retryOn409 ?? true,
    conditionalPutFallback: incoming.conditionalPutFallback ?? existing?.conditionalPutFallback ?? true,
    useFileJumpPreset: incoming.useFileJumpPreset ?? existing?.useFileJumpPreset ?? false,
  };

  const { password, ...rest } = merged;
  const stored: StoredAccountFile = { ...rest };
  if (password) {
    if (safeStorage.isEncryptionAvailable()) {
      stored.passwordEnc = safeStorage.encryptString(password).toString('base64');
    } else {
      stored.passwordPlain = password;
    }
  }
  atomicWriteJson(accountPath(), stored);
  return toPublicAccount(merged)!;
}

function getStore(cfg = loadConfig()): LibreraProfileStore {
  return new LibreraProfileStore(cfg.syncRootDir, cfg.profileName, cfg.deviceId);
}

function pushSyncEvent(evt: SyncLogEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('sync:event', evt);
  }
}

function isAllowedBookPath(targetPath: string, cfg: AppConfig): boolean {
  const roots = [cfg.syncRootDir, ...cfg.watchedFolders];
  for (const root of roots) {
    if (!root) continue;
    try {
      assertPathInside(root, targetPath);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function getCachedRemoteEntries(cfg: AppConfig) {
  const account = loadAccount();
  const key = account ? makeAccountKey(account, cfg.syncRootDir) : undefined;
  return loadRemoteCatalogCache(getUserDataDir(), key);
}

function restartAutoSyncTimer(cfg: AppConfig): void {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
  if (cfg.autoSyncIntervalMin > 0) {
    autoSyncTimer = setInterval(() => {
      if (syncEngine.isRunning()) return;
      const account = loadAccount();
      if (!account) return;
      // Periodic background sync always uses lightweight metadata-first profile sync (never crawls Books/)
      currentAbort = new AbortController();
      void syncEngine.runSync({
        account,
        store: getStore(cfg),
        userDataDir: getUserDataDir(),
        mode: 'metadata-first',
        signal: currentAbort.signal,
        onEvent: pushSyncEvent,
      });
    }, cfg.autoSyncIntervalMin * 60_000);
  }
}

function resolveIconPath(): string {
  const packaged = path.join(app.getAppPath(), 'build', 'icon.png');
  if (fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, '..', 'build', 'icon.png');
}

function createWindow(): void {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 600,
    title: 'Librera Desktop',
    backgroundColor: '#2E1A47',
    icon: resolveIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  // Config & native pickers
  ipcMain.handle('config:get', () => loadConfig());
  ipcMain.handle('config:update', (_e, patch: Partial<AppConfig>) => {
    const cur = loadConfig();
    return saveConfig({
      ...cur,
      ...patch,
      readerSettings: {
        ...cur.readerSettings,
        ...(patch.readerSettings ?? {}),
      },
    });
  });

  ipcMain.handle('dialog:pickDirectory', async () => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle('dialog:pickFiles', async (_e, filters?: Array<{ name: string; extensions: string[] }>) => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile', 'multiSelections'],
      filters: filters ?? [
        { name: 'Ebooks', extensions: ['epub', 'pdf', 'mobi', 'azw3', 'azw', 'fb2', 'cbz', 'txt', 'md'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('shell:revealFile', (_e, filePath: string) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    return false;
  });

  // Library (instant local cache on startup; zero blocking WebDAV scans!)
  ipcMain.handle('library:getBooks', () => {
    const cached = loadLibraryIndexCache(getUserDataDir());
    if (cached.length > 0) return cached;
    const cfg = loadConfig();
    const remoteCache = getCachedRemoteEntries(cfg);
    return scanLibrary({
      store: getStore(cfg),
      watchedFolders: cfg.watchedFolders,
      remoteEntries: remoteCache.books,
      userDataDir: getUserDataDir(),
    });
  });

  ipcMain.handle('library:scan', () => {
    const cfg = loadConfig();
    const remoteCache = getCachedRemoteEntries(cfg);
    return scanLibrary({
      store: getStore(cfg),
      watchedFolders: cfg.watchedFolders,
      remoteEntries: remoteCache.books,
      userDataDir: getUserDataDir(),
    });
  });

  ipcMain.handle('library:importFiles', (_e, filePaths: string[]) => {
    const cfg = loadConfig();
    const store = getStore(cfg);
    store.ensureDirs();
    let imported = 0;
    for (const src of filePaths) {
      if (!src || !fs.existsSync(src)) continue;
      const dst = path.join(store.booksDir, path.basename(src));
      if (path.resolve(src) !== path.resolve(dst) && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
        imported += 1;
      }
    }
    const remoteCache = getCachedRemoteEntries(cfg);
    const books = scanLibrary({
      store,
      watchedFolders: cfg.watchedFolders,
      remoteEntries: remoteCache.books,
      userDataDir: getUserDataDir(),
    });
    return { imported, books };
  });

  ipcMain.handle('library:updateMetadata', (_e, assetStem: string, patch: BookMetadataOverride) => {
    saveMetadataOverride(getUserDataDir(), assetStem, patch);
    const cfg = loadConfig();
    const remoteCache = getCachedRemoteEntries(cfg);
    return scanLibrary({
      store: getStore(cfg),
      watchedFolders: cfg.watchedFolders,
      remoteEntries: remoteCache.books,
      userDataDir: getUserDataDir(),
      extractMetadata: false,
    });
  });

  ipcMain.handle('library:getTags', () => getStore().loadMergedTags().allTags);
  ipcMain.handle('library:createTag', (_e, tag: string) => {
    const store = getStore();
    store.createTag(tag);
    return store.loadMergedTags().allTags;
  });
  ipcMain.handle('library:deleteTag', (_e, tag: string) => {
    const store = getStore();
    store.deleteTag(tag);
    return store.loadMergedTags().allTags;
  });
  ipcMain.handle('library:setTags', (_e, fileName: string, tags: string[]) => {
    getStore().setBookTags(fileName, tags);
    return true;
  });

  ipcMain.handle('library:toggleFavorite', (_e, fileName: string, favorite: boolean) => {
    getStore().setFavorite(fileName, favorite);
    return true;
  });
  ipcMain.handle('library:toggleExcluded', (_e, fileName: string, excluded: boolean) => {
    getStore().setExcluded(fileName, excluded);
    return true;
  });
  ipcMain.handle('library:resetProgress', (_e, fileName: string) => {
    getStore().saveProgress(fileName, { p: 0, pt: '', cfi: '', t: Date.now() });
    return true;
  });
  ipcMain.handle('library:markRead', (_e, fileName: string) => {
    getStore().saveProgress(fileName, { p: 1, t: Date.now() });
    return true;
  });

  ipcMain.handle('library:exportAnymdSidecar', (_e, assetStem: string) => {
    const cfg = loadConfig();
    const store = getStore(cfg);
    const books = loadLibraryIndexCache(getUserDataDir());
    const book = books.find((b) => b.assetStem === assetStem);
    if (!book) throw new Error(`Book not found: ${assetStem}`);
    const key = normalizeBookKey(book.primaryFileName).toLowerCase();
    const bms = store.loadMergedBookmarks().filter((bm) => normalizeBookKey(bm.path).toLowerCase() === key);
    const anns = store.loadMergedAnnotations().filter((an) => normalizeBookKey(an.path).toLowerCase() === key);
    const targetDir = book.primaryLocalPath ? path.dirname(book.primaryLocalPath) : store.booksDir;
    fs.mkdirSync(targetDir, { recursive: true });
    const sidecarPath = path.join(targetDir, `${book.primaryFileName}.anymd`);
    return exportAnymdSidecar(book, bms, anns, sidecarPath);
  });

  // File & cover reading for ReaderView
  ipcMain.handle('book:readBytes', (_e, filePath: string) => {
    const cfg = loadConfig();
    if (!isAllowedBookPath(filePath, cfg)) {
      throw new Error('Blocked access outside allowed library folders.');
    }
    const buf = fs.readFileSync(filePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  });

  ipcMain.handle('book:getCoverDataUrl', (_e, coverPath: string | null) => {
    if (!coverPath || !fs.existsSync(coverPath)) return null;
    try {
      const coversDir = path.join(getUserDataDir(), 'covers');
      assertPathInside(coversDir, coverPath);
      const ext = path.extname(coverPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const data = fs.readFileSync(coverPath);
      return `data:${mime};base64,${data.toString('base64')}`;
    } catch {
      return null;
    }
  });

  // Progress, Bookmarks, Annotations (exact Librera flat JSON)
  ipcMain.handle('progress:get', (_e, fileName: string) => {
    const map = getStore().loadMergedProgress();
    const exact = map.get(normalizeBookKey(fileName));
    if (exact) return exact;
    const lower = normalizeBookKey(fileName).toLowerCase();
    return Array.from(map.entries()).find(([k]) => k.toLowerCase() === lower)?.[1] ?? null;
  });

  ipcMain.handle('progress:save', (_e, fileName: string, patch: Partial<LibreraProgressEntry>) => {
    const store = getStore();
    const saved = store.saveProgress(fileName, patch);
    store.touchRecent(fileName, saved.t);
    return saved;
  });

  ipcMain.handle('bookmarks:list', (_e, fileName?: string): LibreraBookmark[] => {
    const all = getStore().loadMergedBookmarks();
    if (!fileName) return all;
    const lower = normalizeBookKey(fileName).toLowerCase();
    return all.filter((b) => normalizeBookKey(b.path).toLowerCase() === lower);
  });

  ipcMain.handle(
    'bookmarks:add',
    (_e, input: { bookPathOrName: string; text: string; p: number; pt?: string; isF?: boolean }) =>
      getStore().addBookmark(input)
  );

  ipcMain.handle('bookmarks:remove', (_e, t: number, bookPathOrName: string) =>
    getStore().removeBookmark(t, bookPathOrName)
  );

  ipcMain.handle('annotations:list', (_e, fileName?: string): LibreraAnnotation[] => {
    const all = getStore().loadMergedAnnotations();
    if (!fileName) return all;
    const lower = normalizeBookKey(fileName).toLowerCase();
    return all.filter((a) => normalizeBookKey(a.path).toLowerCase() === lower);
  });

  ipcMain.handle(
    'annotations:add',
    (
      _e,
      input: {
        bookPathOrName: string;
        type?: number;
        color?: string;
        text: string;
        page?: number;
        p: number;
        rects?: string;
        cfi?: string;
        pt?: string;
      }
    ) => getStore().addAnnotation(input)
  );

  ipcMain.handle('annotations:remove', (_e, t: number, bookPathOrName: string) =>
    getStore().removeAnnotation(t, bookPathOrName)
  );

  // WebDAV Account & Operations
  ipcMain.handle('webdav:getAccount', () => toPublicAccount(loadAccount()));
  ipcMain.handle('webdav:saveAccount', (_e, patch: Partial<WebDavAccountConfig>) => saveAccount(patch));
  ipcMain.handle('webdav:clearAccount', () => {
    const fp = accountPath();
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return null;
  });

  ipcMain.handle('webdav:diagnose', async () => {
    const account = loadAccount();
    if (!account) throw new Error('Configure and save a WebDAV account first.');
    const client = WebDavClient.fromAccount(account);
    return client.runDiagnostics();
  });

  ipcMain.handle('webdav:listDevices', () => getStore().listDevices());

  ipcMain.handle('webdav:getRemoteCatalogCache', () => getCachedRemoteEntries(loadConfig()));

  ipcMain.handle('webdav:listRemoteFolder', async (_e, relPath = '') => {
    const account = loadAccount();
    if (!account) throw new Error('No WebDAV account configured.');
    return syncEngine.listRemoteDirectory(account, relPath);
  });

  ipcMain.handle('webdav:scanRemoteCatalog', async (_e, opts?: { rootSubFolder?: string; resume?: boolean }) => {
    const account = loadAccount();
    if (!account) throw new Error('No WebDAV account configured.');
    const cfg = loadConfig();
    currentAbort = new AbortController();
    try {
      const cache = await syncEngine.scanRemoteCatalogChunked({
        account,
        store: getStore(cfg),
        userDataDir: getUserDataDir(),
        rootSubFolder: opts?.rootSubFolder ?? 'Books',
        resume: opts?.resume ?? true,
        signal: currentAbort.signal,
        onEvent: pushSyncEvent,
      });
      scanLibrary({
        store: getStore(cfg),
        watchedFolders: cfg.watchedFolders,
        remoteEntries: cache.books,
        userDataDir: getUserDataDir(),
        extractMetadata: false,
      });
      return cache;
    } finally {
      currentAbort = null;
    }
  });

  ipcMain.handle('webdav:syncNow', async (_e, overrideMode?: 'metadata-first' | 'full-mirror') => {
    const account = loadAccount();
    if (!account) throw new Error('No WebDAV account configured.');
    const cfg = loadConfig();
    currentAbort = new AbortController();
    try {
      const res = await syncEngine.runSync({
        account,
        store: getStore(cfg),
        userDataDir: getUserDataDir(),
        mode: overrideMode ?? cfg.syncMode,
        signal: currentAbort.signal,
        onEvent: pushSyncEvent,
      });
      const remoteCache = getCachedRemoteEntries(cfg);
      scanLibrary({
        store: getStore(cfg),
        watchedFolders: cfg.watchedFolders,
        remoteEntries: remoteCache.books,
        userDataDir: getUserDataDir(),
      });
      return res;
    } finally {
      currentAbort = null;
    }
  });

  ipcMain.handle('webdav:cancelSync', () => {
    if (currentAbort) {
      currentAbort.abort();
      currentAbort = null;
      return true;
    }
    return false;
  });

  ipcMain.handle('webdav:downloadBook', async (_e, remoteRelPath: string, expectedSize?: number) => {
    const account = loadAccount();
    if (!account) throw new Error('No WebDAV account configured.');
    const cfg = loadConfig();
    currentAbort = new AbortController();
    try {
      const dl = await syncEngine.downloadRemoteBook({
        account,
        store: getStore(cfg),
        remoteRelPath,
        expectedSize,
        signal: currentAbort.signal,
        onEvent: pushSyncEvent,
      });
      const remoteCache = getCachedRemoteEntries(cfg);
      scanLibrary({
        store: getStore(cfg),
        watchedFolders: cfg.watchedFolders,
        remoteEntries: remoteCache.books,
        userDataDir: getUserDataDir(),
      });
      return dl;
    } finally {
      currentAbort = null;
    }
  });

  ipcMain.handle('webdav:uploadBook', async (_e, localFilePath: string) => {
    const account = loadAccount();
    if (!account) throw new Error('No WebDAV account configured.');
    const cfg = loadConfig();
    currentAbort = new AbortController();
    try {
      return await syncEngine.uploadLocalBook({
        account,
        store: getStore(cfg),
        localFilePath,
        signal: currentAbort.signal,
        onEvent: pushSyncEvent,
      });
    } finally {
      currentAbort = null;
    }
  });

  // Koodo Reader Import Bridge
  ipcMain.handle('koodo:importBackupZip', async () => {
    const pick = await dialog.showOpenDialog(mainWindow!, {
      title: 'Select Koodo Reader data.zip Backup',
      properties: ['openFile'],
      filters: [{ name: 'ZIP Archives', extensions: ['zip'] }],
    });
    if (pick.canceled || pick.filePaths.length === 0) return null;
    const cfg = loadConfig();
    const res = importKoodoBackupZip(pick.filePaths[0], getStore(cfg));
    const remoteCache = getCachedRemoteEntries(cfg);
    scanLibrary({
      store: getStore(cfg),
      watchedFolders: cfg.watchedFolders,
      remoteEntries: remoteCache.books,
      userDataDir: getUserDataDir(),
    });
    return res;
  });

  ipcMain.handle('koodo:importWebDav', async (_e, koodoSubFolder = 'KoodoReader') => {
    const account = loadAccount();
    if (!account) throw new Error('Configure a WebDAV account first.');
    const cfg = loadConfig();
    const res = await importKoodoFromWebDav(account, getStore(cfg), getUserDataDir(), koodoSubFolder);
    const remoteCache = getCachedRemoteEntries(cfg);
    scanLibrary({
      store: getStore(cfg),
      watchedFolders: cfg.watchedFolders,
      remoteEntries: remoteCache.books,
      userDataDir: getUserDataDir(),
    });
    return res;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    registerIpcHandlers();
    createWindow();
    restartAutoSyncTimer(loadConfig());

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
