import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppConfig,
  BookMetadataOverride,
  BookRecord,
  DeviceInfo,
  KoodoImportResult,
  LibreraAnnotation,
  LibreraBookmark,
  LibreraProgressEntry,
  RemoteCatalogCache,
  SyncLogEvent,
  SyncMode,
  SyncResult,
  WebDavAccountConfig,
  WebDavAccountPublic,
  WebDavDiagnosticsResult,
  WebDavEntry,
} from '../src/shared/types';

export interface LibreraApi {
  configGet(): Promise<AppConfig>;
  configUpdate(patch: Partial<AppConfig>): Promise<AppConfig>;
  pickDirectory(): Promise<string | null>;
  pickFiles(filters?: Array<{ name: string; extensions: string[] }>): Promise<string[]>;
  revealFile(filePath: string): Promise<boolean>;

  getBooks(): Promise<BookRecord[]>;
  scanLibrary(): Promise<BookRecord[]>;
  importFiles(filePaths: string[]): Promise<{ imported: number; books: BookRecord[] }>;
  updateMetadata(assetStem: string, patch: BookMetadataOverride): Promise<BookRecord[]>;
  getTags(): Promise<string[]>;
  createTag(tag: string): Promise<string[]>;
  deleteTag(tag: string): Promise<string[]>;
  setTags(fileName: string, tags: string[]): Promise<boolean>;
  toggleFavorite(fileName: string, favorite: boolean): Promise<boolean>;
  toggleExcluded(fileName: string, excluded: boolean): Promise<boolean>;
  resetProgress(fileName: string): Promise<boolean>;
  markRead(fileName: string): Promise<boolean>;
  exportAnymdSidecar(assetStem: string): Promise<string>;

  readBookBytes(filePath: string): Promise<Uint8Array>;
  getCoverDataUrl(coverPath: string | null): Promise<string | null>;

  getProgress(fileName: string): Promise<LibreraProgressEntry | null>;
  saveProgress(fileName: string, patch: Partial<LibreraProgressEntry>): Promise<LibreraProgressEntry>;
  listBookmarks(fileName?: string): Promise<LibreraBookmark[]>;
  addBookmark(input: { bookPathOrName: string; text: string; p: number; pt?: string; isF?: boolean }): Promise<LibreraBookmark>;
  removeBookmark(t: number, bookPathOrName: string): Promise<number>;
  listAnnotations(fileName?: string): Promise<LibreraAnnotation[]>;
  addAnnotation(input: {
    bookPathOrName: string;
    type?: number;
    color?: string;
    text: string;
    page?: number;
    p: number;
    rects?: string;
    cfi?: string;
    pt?: string;
  }): Promise<LibreraAnnotation>;
  removeAnnotation(t: number, bookPathOrName: string): Promise<number>;

  webdavGetAccount(): Promise<WebDavAccountPublic | null>;
  webdavSaveAccount(patch: Partial<WebDavAccountConfig>): Promise<WebDavAccountPublic>;
  webdavClearAccount(): Promise<null>;
  webdavDiagnose(): Promise<WebDavDiagnosticsResult>;
  webdavListDevices(): Promise<DeviceInfo[]>;
  webdavGetRemoteCatalogCache(): Promise<RemoteCatalogCache>;
  webdavListRemoteFolder(relPath?: string): Promise<WebDavEntry[]>;
  webdavScanRemoteCatalog(opts?: { rootSubFolder?: string; resume?: boolean }): Promise<RemoteCatalogCache>;
  webdavSyncNow(mode?: SyncMode): Promise<SyncResult>;
  webdavCancelSync(): Promise<boolean>;
  webdavDownloadBook(
    remoteRelPath: string,
    expectedSize?: number
  ): Promise<{ localPath: string; size: number; sha256: string; resumedBytes: number; usedRanges: boolean }>;
  webdavUploadBook(localFilePath: string): Promise<{ remoteRelPath: string; size: number }>;

  koodoImportBackupZip(): Promise<KoodoImportResult | null>;
  koodoImportWebDav(subFolder?: string): Promise<KoodoImportResult>;

  onSyncEvent(cb: (evt: SyncLogEvent) => void): () => void;
}

const api: LibreraApi = {
  configGet: () => ipcRenderer.invoke('config:get'),
  configUpdate: (patch) => ipcRenderer.invoke('config:update', patch),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  pickFiles: (filters) => ipcRenderer.invoke('dialog:pickFiles', filters),
  revealFile: (filePath) => ipcRenderer.invoke('shell:revealFile', filePath),

  getBooks: () => ipcRenderer.invoke('library:getBooks'),
  scanLibrary: () => ipcRenderer.invoke('library:scan'),
  importFiles: (filePaths) => ipcRenderer.invoke('library:importFiles', filePaths),
  updateMetadata: (assetStem, patch) => ipcRenderer.invoke('library:updateMetadata', assetStem, patch),
  getTags: () => ipcRenderer.invoke('library:getTags'),
  createTag: (tag) => ipcRenderer.invoke('library:createTag', tag),
  deleteTag: (tag) => ipcRenderer.invoke('library:deleteTag', tag),
  setTags: (fileName, tags) => ipcRenderer.invoke('library:setTags', fileName, tags),
  toggleFavorite: (fileName, favorite) => ipcRenderer.invoke('library:toggleFavorite', fileName, favorite),
  toggleExcluded: (fileName, excluded) => ipcRenderer.invoke('library:toggleExcluded', fileName, excluded),
  resetProgress: (fileName) => ipcRenderer.invoke('library:resetProgress', fileName),
  markRead: (fileName) => ipcRenderer.invoke('library:markRead', fileName),
  exportAnymdSidecar: (assetStem) => ipcRenderer.invoke('library:exportAnymdSidecar', assetStem),

  readBookBytes: (filePath) => ipcRenderer.invoke('book:readBytes', filePath),
  getCoverDataUrl: (coverPath) => ipcRenderer.invoke('book:getCoverDataUrl', coverPath),

  getProgress: (fileName) => ipcRenderer.invoke('progress:get', fileName),
  saveProgress: (fileName, patch) => ipcRenderer.invoke('progress:save', fileName, patch),
  listBookmarks: (fileName) => ipcRenderer.invoke('bookmarks:list', fileName),
  addBookmark: (input) => ipcRenderer.invoke('bookmarks:add', input),
  removeBookmark: (t, bookPathOrName) => ipcRenderer.invoke('bookmarks:remove', t, bookPathOrName),
  listAnnotations: (fileName) => ipcRenderer.invoke('annotations:list', fileName),
  addAnnotation: (input) => ipcRenderer.invoke('annotations:add', input),
  removeAnnotation: (t, bookPathOrName) => ipcRenderer.invoke('annotations:remove', t, bookPathOrName),

  webdavGetAccount: () => ipcRenderer.invoke('webdav:getAccount'),
  webdavSaveAccount: (patch) => ipcRenderer.invoke('webdav:saveAccount', patch),
  webdavClearAccount: () => ipcRenderer.invoke('webdav:clearAccount'),
  webdavDiagnose: () => ipcRenderer.invoke('webdav:diagnose'),
  webdavListDevices: () => ipcRenderer.invoke('webdav:listDevices'),
  webdavGetRemoteCatalogCache: () => ipcRenderer.invoke('webdav:getRemoteCatalogCache'),
  webdavListRemoteFolder: (relPath) => ipcRenderer.invoke('webdav:listRemoteFolder', relPath),
  webdavScanRemoteCatalog: (opts) => ipcRenderer.invoke('webdav:scanRemoteCatalog', opts),
  webdavSyncNow: (mode) => ipcRenderer.invoke('webdav:syncNow', mode),
  webdavCancelSync: () => ipcRenderer.invoke('webdav:cancelSync'),
  webdavDownloadBook: (remoteRelPath, expectedSize) =>
    ipcRenderer.invoke('webdav:downloadBook', remoteRelPath, expectedSize),
  webdavUploadBook: (localFilePath) => ipcRenderer.invoke('webdav:uploadBook', localFilePath),

  koodoImportBackupZip: () => ipcRenderer.invoke('koodo:importBackupZip'),
  koodoImportWebDav: (subFolder) => ipcRenderer.invoke('koodo:importWebDav', subFolder),

  onSyncEvent: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, evt: SyncLogEvent) => cb(evt);
    ipcRenderer.on('sync:event', handler);
    return () => ipcRenderer.removeListener('sync:event', handler);
  },
};

contextBridge.exposeInMainWorld('libreraApi', api);
