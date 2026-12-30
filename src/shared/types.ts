export type SyncMode = 'metadata-first' | 'full-mirror';

export type BookExtension =
  | 'epub'
  | 'pdf'
  | 'mobi'
  | 'azw3'
  | 'azw'
  | 'kf8'
  | 'fb2'
  | 'cbz'
  | 'txt'
  | 'md';

export type RenditionRole =
  | 'source_master'
  | 'vector_master'
  | 'print_export'
  | 'web_preview'
  | 'sister_rendition'
  | 'ebook_primary';

export interface BookRendition {
  ext: BookExtension;
  role: RenditionRole;
  fileName: string;
  localPath: string | null;
  remoteRelPath: string | null;
  size: number;
  modified: number;
  isLocal: boolean;
  isRemote: boolean;
}

/** Exact Librera Reader Android app-Progress.json entry fields. */
export interface LibreraProgressEntry {
  z: number;
  sp: boolean;
  cp: boolean;
  dp: boolean;
  dc: boolean;
  lk: number;
  x: number;
  y: number;
  s: number;
  d: number;
  p: number;
  pt?: string;
  cfi?: string;
  t: number;
  ln?: string;
  pc?: number;
  rtl: boolean;
}

/** Exact Librera Reader Android app-Bookmarks.json entry fields. */
export interface LibreraBookmark {
  path: string;
  text: string;
  pt?: string;
  p: number;
  t: number;
  isF: boolean;
  deviceId?: string;
  sourceFile?: string;
}

/** Exact Librera Reader Android app-Annotations.json entry fields. */
export interface LibreraAnnotation {
  path: string;
  t: number;
  /** 0 = HIGHLIGHT, 1 = UNDERLINE, 2 = STRIKEOUT */
  type: number;
  color: string;
  text: string;
  page: number;
  p: number;
  rects: string;
  cfi: string;
  pt: string;
  deviceId?: string;
  sourceFile?: string;
}

/** Exact Librera Reader Android app-Favorite/Recent/Exclude entry fields. */
export interface LibreraSimpleMeta {
  name?: string;
  path: string;
  time: number;
}

export type LibreraTags2Map = Record<string, string[]>;

export interface BookRecord {
  id: string;
  assetStem: string;
  primaryFileName: string;
  primaryLocalPath: string | null;
  primaryRemoteRelPath: string | null;
  ext: BookExtension;
  title: string;
  author: string;
  series: string;
  seriesIndex: number | null;
  genre: string;
  language: string;
  publisher: string;
  publishedYear: string;
  isbn: string;
  description: string;
  size: number;
  modified: number;
  coverDataUrl?: string | null;
  coverPath: string | null;
  renditions: BookRendition[];
  tags: string[];
  isFavorite: boolean;
  isRecent: boolean;
  recentTime: number;
  isExcluded: boolean;
  progress: number;
  progressTime: number;
  progressCfi?: string;
  progressPt?: string;
  bookmarkCount: number;
  annotationCount: number;
  syncState: 'local' | 'synced' | 'cloud-only';
  sidecarPath: string | null;
}

export interface BookMetadataOverride {
  title?: string;
  author?: string;
  series?: string;
  seriesIndex?: number | null;
  genre?: string;
  language?: string;
  publisher?: string;
  publishedYear?: string;
  isbn?: string;
  description?: string;
}

export interface DeviceInfo {
  deviceId: string;
  displayName: string;
  isCurrentDevice: boolean;
  files: string[];
  progressCount: number;
  bookmarkCount: number;
  annotationCount: number;
  favoriteCount: number;
  tagCount: number;
  lastModified: number;
}

export interface WebDavEntry {
  path: string;
  name: string;
  isFolder: boolean;
  size: number;
  modified: number;
  etag: string | null;
}

export interface WebDavAccountConfig {
  baseUrl: string;
  remoteFolder: string;
  username: string;
  password: string;
  allowInsecureTls: boolean;
  timeoutMs: number;
  idleTimeoutMs: number;
  maxRetries: number;
  chunkSizeBytes: number;
  requestDelayMs: number;
  retryOn409: boolean;
  conditionalPutFallback: boolean;
  useFileJumpPreset?: boolean;
}

export interface WebDavAccountPublic extends Omit<WebDavAccountConfig, 'password'> {
  hasPassword: boolean;
  passwordMasked: string;
}

export interface WebDavDiagnosticStep {
  step: number;
  name: string;
  status: 'pass' | 'warn' | 'fail';
  durationMs: number;
  detail: string;
}

export interface WebDavCapabilities {
  supportsEtag: boolean;
  supportsConditionalPut: boolean;
  supportsRangeGet: boolean;
  supportsOcMTime: boolean;
  slashRedirected: boolean;
  mkcolReturned409: boolean;
  xmlPrefixDetected: string;
}

export interface WebDavDiagnosticsResult {
  ok: boolean;
  checkedAt: string;
  serverHeader: string | null;
  steps: WebDavDiagnosticStep[];
  capabilities: WebDavCapabilities;
}

export interface SyncLogEvent {
  ts: string;
  level: 'info' | 'warn' | 'error' | 'success';
  stage: string;
  path?: string;
  message: string;
  bytesDone?: number;
  bytesTotal?: number;
  filesDone?: number;
  filesTotal?: number;
}

export interface SyncResult {
  ok: boolean;
  mode: SyncMode;
  startedAt: string;
  finishedAt: string;
  downloadedCount: number;
  uploadedCount: number;
  deletedLocalCount: number;
  deletedRemoteCount: number;
  conflictCount: number;
  errorCount: number;
  cancelled: boolean;
  summary: string;
  errors: Array<{ path: string; message: string }>;
}

export interface RemoteCatalogCache {
  accountKey: string;
  updatedAt: string;
  pendingFolders: string[];
  scannedFolders: string[];
  books: WebDavEntry[];
  complete: boolean;
}

export interface ReaderSettings {
  theme: 'paper' | 'sepia' | 'amber' | 'indigo' | 'slate';
  fontSize: number;
  lineHeight: number;
  margin: number;
  flow: 'paginated' | 'scrolled';
  columns: 1 | 2;
  pdfInvertNight: boolean;
}

export interface AppConfig {
  syncRootDir: string;
  watchedFolders: string[];
  profileName: string;
  deviceId: string;
  syncMode: SyncMode;
  autoSyncOnClose: boolean;
  autoSyncIntervalMin: number;
  readerSettings: ReaderSettings;
}

export interface KoodoImportResult {
  ok: boolean;
  booksImported: number;
  booksSkipped: number;
  bookmarksImported: number;
  annotationsImported: number;
  progressImported: number;
  warnings: string[];
}
