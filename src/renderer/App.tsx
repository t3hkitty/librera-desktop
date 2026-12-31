import React, { useCallback, useEffect, useState } from 'react';
import type {
  AppConfig,
  BookMetadataOverride,
  BookRecord,
  BookRendition,
  DeviceInfo,
  LibreraAnnotation,
  LibreraBookmark,
  ReaderSettings,
  RemoteCatalogCache,
  SyncLogEvent,
  SyncMode,
  WebDavAccountConfig,
  WebDavAccountPublic,
  WebDavEntry,
} from '../shared/types';
import { BookDetailModal } from './components/BookDetailModal';
import { BookmarksHighlightsView } from './components/BookmarksHighlightsView';
import { FolderTreeView } from './components/FolderTreeView';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';
import { WebDavSyncView } from './components/WebDavSyncView';

type TabKey = 'library' | 'recent' | 'favorites' | 'tags' | 'folders' | 'bookmarks' | 'sync';

export const App: React.FC = () => {
  const [tab, setTab] = useState<TabKey>('library');
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [account, setAccount] = useState<WebDavAccountPublic | null>(null);
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [allTags, setAllTags] = useState<string[]>([]);
  const [bookmarks, setBookmarks] = useState<LibreraBookmark[]>([]);
  const [annotations, setAnnotations] = useState<LibreraAnnotation[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [catalogCache, setCatalogCache] = useState<RemoteCatalogCache | null>(null);
  const [logs, setLogs] = useState<SyncLogEvent[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [editingBook, setEditingBook] = useState<BookRecord | null>(null);
  const [readingState, setReadingState] = useState<{
    book: BookRecord;
    rendition: BookRendition;
    initialLocation?: { p?: number; cfi?: string; page?: number };
  } | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? '' : prev));
    }, 3600);
  }, []);

  const refreshLocalState = useCallback(async (forceScan = false) => {
    const [nextBooks, nextTags, nextBms, nextAnns, nextDevices, nextCache] = await Promise.all([
      forceScan ? window.libreraApi.scanLibrary() : window.libreraApi.getBooks(),
      window.libreraApi.getTags(),
      window.libreraApi.listBookmarks(),
      window.libreraApi.listAnnotations(),
      window.libreraApi.webdavListDevices(),
      window.libreraApi.webdavGetRemoteCatalogCache(),
    ]);
    setBooks(nextBooks);
    setAllTags(nextTags);
    setBookmarks(nextBms);
    setAnnotations(nextAnns);
    setDevices(nextDevices);
    setCatalogCache(nextCache);
  }, []);

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      const [cfg, acc] = await Promise.all([window.libreraApi.configGet(), window.libreraApi.webdavGetAccount()]);
      if (!mounted) return;
      setConfig(cfg);
      setAccount(acc);
      // Fast local-only load — zero blocking WebDAV scans on startup!
      await refreshLocalState(false);
    };
    void init();

    const off = window.libreraApi.onSyncEvent((evt) => {
      setLogs((prev) => [...prev.slice(-199), evt]);
    });
    return () => {
      mounted = false;
      off();
    };
  }, [refreshLocalState]);

  const handleUpdateConfig = async (patch: Partial<AppConfig>) => {
    const updated = await window.libreraApi.configUpdate(patch);
    setConfig(updated);
    if (patch.syncRootDir || patch.profileName || patch.deviceId || patch.watchedFolders) {
      await refreshLocalState(true);
    }
  };

  const handleUpdateReaderSettings = async (patch: Partial<ReaderSettings>) => {
    if (!config) return;
    const updated = await window.libreraApi.configUpdate({
      readerSettings: { ...config.readerSettings, ...patch },
    });
    setConfig(updated);
  };

  const handleImportFiles = async () => {
    const files = await window.libreraApi.pickFiles();
    if (files.length === 0) return;
    const res = await window.libreraApi.importFiles(files);
    setBooks(res.books);
    showToast(`✨ Imported ${res.imported} book(s) into Books/`);
  };

  const handleSyncNow = async (mode?: SyncMode) => {
    if (!account) {
      setTab('sync');
      showToast('⏳ Configure WebDAV first');
      return;
    }
    setIsBusy(true);
    try {
      const res = await window.libreraApi.webdavSyncNow(mode);
      await refreshLocalState(false);
      showToast(`${res.ok ? '✨' : '⏳'} Sync: ${res.summary}`);
    } catch (err) {
      showToast(`✕ Sync error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsBusy(false);
    }
  };

  const handleCancelSync = async () => {
    await window.libreraApi.webdavCancelSync();
    showToast('🐾 Cancelling transfer (checkpoint saved)...');
  };

  const handleDownloadRendition = async (r: BookRendition) => {
    if (!r.remoteRelPath) return;
    setIsBusy(true);
    try {
      const dl = await window.libreraApi.webdavDownloadBook(r.remoteRelPath, r.size);
      await refreshLocalState(false);
      showToast(`✨ Downloaded ${r.fileName} (${dl.usedRanges ? 'chunked Range' : 'stream'})`);
    } catch (err) {
      showToast(`✕ Download failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsBusy(false);
    }
  };

  const handleUploadRendition = async (r: BookRendition) => {
    if (!r.localPath) return;
    setIsBusy(true);
    try {
      await window.libreraApi.webdavUploadBook(r.localPath);
      await refreshLocalState(true);
      showToast(`✨ Uploaded ${r.fileName} to WebDAV Books/`);
    } catch (err) {
      showToast(`✕ Upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsBusy(false);
    }
  };

  const handleOpenBook = (
    book: BookRecord,
    rendition?: BookRendition,
    initialLocation?: { p?: number; cfi?: string; page?: number }
  ) => {
    const target = rendition ?? book.renditions.find((r) => r.isLocal) ?? book.renditions[0];
    if (!target) return;
    if (!target.isLocal) {
      void handleDownloadRendition(target);
      return;
    }
    setReadingState({ book, rendition: target, initialLocation });
  };

  const handleCloseReader = async () => {
    setReadingState(null);
    await refreshLocalState(true);
    if (config?.autoSyncOnClose && account && !isBusy) {
      // Lightweight metadata-first profile sync on book close
      void handleSyncNow('metadata-first');
    }
  };

  const handleJumpToLocation = (fileName: string, target: { p: number; cfi?: string; page?: number }) => {
    const lower = fileName.toLowerCase();
    for (const book of books) {
      const matchR = book.renditions.find((r) => r.fileName.toLowerCase() === lower);
      if (matchR) {
        handleOpenBook(book, matchR, target);
        return;
      }
    }
    showToast(`⏳ Book "${fileName}" not found in local index.`);
  };

  const handleSaveMetadata = async (assetStem: string, patch: BookMetadataOverride) => {
    const next = await window.libreraApi.updateMetadata(assetStem, patch);
    setBooks(next);
    showToast('✨ Saved metadata override');
  };

  const handleSetTags = async (fileName: string, tags: string[]) => {
    await window.libreraApi.setTags(fileName, tags);
    await refreshLocalState(true);
  };

  const handleCreateTag = async (tag: string) => {
    const next = await window.libreraApi.createTag(tag);
    setAllTags(next);
  };

  const handleDeleteTag = async (tag: string) => {
    const next = await window.libreraApi.deleteTag(tag);
    setAllTags(next);
    await refreshLocalState(true);
  };

  const handleExportSidecar = async (book: BookRecord) => {
    const sidecarPath = await window.libreraApi.exportAnymdSidecar(book.assetStem);
    await refreshLocalState(true);
    showToast(`🌸 Exported ${sidecarPath}`);
  };

  const handleScanRemoteCatalog = async (rootSubFolder: string, resume: boolean) => {
    setIsBusy(true);
    try {
      const cache = await window.libreraApi.webdavScanRemoteCatalog({ rootSubFolder, resume });
      setCatalogCache(cache);
      await refreshLocalState(false);
      showToast(
        cache.complete
          ? `✨ Indexed ${cache.books.length} remote file(s)`
          : `⏳ Scan paused: ${cache.pendingFolders.length} folder(s) queued`
      );
    } catch (err) {
      showToast(`✕ Catalog scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsBusy(false);
    }
  };

  const handleDownloadRemoteEntry = async (entry: WebDavEntry) => {
    setIsBusy(true);
    try {
      await window.libreraApi.webdavDownloadBook(entry.path, entry.size);
      await refreshLocalState(true);
      showToast(`✨ Pulled ${entry.name}`);
    } catch (err) {
      showToast(`✕ Pull failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsBusy(false);
    }
  };

  if (!config) {
    return (
      <div style={{ padding: 24, fontWeight: 900, background: '#2e1a47', color: '#fffbeb', height: '100vh' }}>
        🐾 Loading Librera Desktop...
      </div>
    );
  }

  const favCount = books.filter((b) => b.isFavorite && !b.isExcluded).length;
  const recentCount = books.filter((b) => (b.isRecent || b.progressTime > 0) && !b.isExcluded).length;
  const activeBookCount = books.filter((b) => !b.isExcluded).length;

  return (
    <div className="app-shell">
      {/* Top Status Bar */}
      <header className="topbar">
        <div className="brand">
          <img src="./icon.svg" alt="Librera Desktop" />
          <span>LIBRERA DESKTOP</span>
          <span className="badge badge-amber">⚡ FILEJUMP-HARDENED</span>
        </div>

        <div className="topbar-status">
          <span className="badge badge-slate" title="Current device folder in profile">
            💻 {config.deviceId}
          </span>
          <span className={`badge ${isBusy ? 'badge-processing' : account ? 'badge-ready' : 'badge-pending'}`}>
            {isBusy ? '🐾 Syncing...' : account ? '✨ Ready' : '⏳ Offline'}
          </span>
          {isBusy ? (
            <button className="btn-xs btn-danger" onClick={() => void handleCancelSync()}>
              ■ Cancel
            </button>
          ) : (
            <button className="btn-xs btn-amber" onClick={() => void handleSyncNow('metadata-first')}>
              ↻ Sync Profile
            </button>
          )}
          <button
            className="btn-xs btn-mint"
            onClick={async () => {
              const dir = await window.libreraApi.pickDirectory();
              if (!dir) return;
              if (!config.watchedFolders.includes(dir)) {
                await handleUpdateConfig({ watchedFolders: [...config.watchedFolders, dir] });
                showToast(`✨ Added folder ${dir}`);
              }
            }}
          >
            + Add Folder
          </button>
        </div>
      </header>

      <div className="main-layout">
        {/* Sidebar */}
        <nav className="sidebar">
          <button className={`nav-item ${tab === 'library' ? 'active' : ''}`} onClick={() => setTab('library')}>
            <span>💜 Library</span>
            <span>{activeBookCount}</span>
          </button>
          <button className={`nav-item ${tab === 'recent' ? 'active' : ''}`} onClick={() => setTab('recent')}>
            <span>⏳ Recent</span>
            <span>{recentCount}</span>
          </button>
          <button className={`nav-item ${tab === 'favorites' ? 'active' : ''}`} onClick={() => setTab('favorites')}>
            <span>✨ Favorites</span>
            <span>{favCount}</span>
          </button>
          <button className={`nav-item ${tab === 'tags' ? 'active' : ''}`} onClick={() => setTab('tags')}>
            <span>🐾 Shelves & Tags</span>
            <span>{allTags.length}</span>
          </button>
          <div className="sidebar-divider" />
          <button className={`nav-item ${tab === 'folders' ? 'active' : ''}`} onClick={() => setTab('folders')}>
            <span>📂 Folders</span>
            <span>{config.watchedFolders.length + 1}</span>
          </button>
          <button className={`nav-item ${tab === 'bookmarks' ? 'active' : ''}`} onClick={() => setTab('bookmarks')}>
            <span>🌸 Marks & Notes</span>
            <span>{bookmarks.length + annotations.length}</span>
          </button>
          <button className={`nav-item ${tab === 'sync' ? 'active' : ''}`} onClick={() => setTab('sync')}>
            <span>🔄 WebDAV Sync</span>
            <span>{devices.length}</span>
          </button>

          <div className="sidebar-meta">
            <div>
              <strong>Profile:</strong> profile.{config.profileName}
            </div>
            <div>
              <strong>Sync:</strong> {config.syncMode}
            </div>
            <div>
              <strong>DB:</strong> Flat JSON + .anymd
            </div>
            <div>
              <strong>Engine:</strong> foliate-js + pdf.js
            </div>
          </div>
        </nav>

        {/* Active View */}
        <main className="content-area">
          {(tab === 'library' || tab === 'recent' || tab === 'favorites' || tab === 'tags') && (
            <LibraryView
              books={books}
              allTags={allTags}
              sectionMode={tab}
              onOpenBook={handleOpenBook}
              onEditBook={setEditingBook}
              onToggleFavorite={async (b) => {
                await window.libreraApi.toggleFavorite(b.primaryFileName, !b.isFavorite);
                await refreshLocalState(true);
              }}
              onToggleExcluded={async (b) => {
                await window.libreraApi.toggleExcluded(b.primaryFileName, !b.isExcluded);
                await refreshLocalState(true);
              }}
              onMarkRead={async (b) => {
                await window.libreraApi.markRead(b.primaryFileName);
                await refreshLocalState(true);
                showToast(`✓ Marked "${b.title}" finished`);
              }}
              onResetProgress={async (b) => {
                await window.libreraApi.resetProgress(b.primaryFileName);
                await refreshLocalState(true);
                showToast(`↺ Reset progress for "${b.title}"`);
              }}
              onDownloadBook={handleDownloadRendition}
              onUploadBook={handleUploadRendition}
              onRevealFile={(p) => void window.libreraApi.revealFile(p)}
              onExportSidecar={handleExportSidecar}
              onRescan={async () => {
                await refreshLocalState(true);
                showToast('✨ Rescanned local library');
              }}
              onImportFiles={handleImportFiles}
              onCreateTag={handleCreateTag}
              onDeleteTag={handleDeleteTag}
            />
          )}

          {tab === 'folders' && (
            <FolderTreeView
              config={config}
              catalogCache={catalogCache}
              hasWebDavAccount={Boolean(account)}
              isBusy={isBusy}
              onAddWatchedFolder={async () => {
                const dir = await window.libreraApi.pickDirectory();
                if (dir && !config.watchedFolders.includes(dir)) {
                  await handleUpdateConfig({ watchedFolders: [...config.watchedFolders, dir] });
                }
              }}
              onRemoveWatchedFolder={async (folder) => {
                await handleUpdateConfig({
                  watchedFolders: config.watchedFolders.filter((f) => f !== folder),
                });
              }}
              onChangeSyncRoot={async () => {
                const dir = await window.libreraApi.pickDirectory();
                if (dir) {
                  await handleUpdateConfig({ syncRootDir: dir });
                  showToast(`✨ Sync root set to ${dir}`);
                }
              }}
              onRescanLocal={async () => {
                await refreshLocalState(true);
                showToast('✨ Rescanned local folders');
              }}
              onRevealPath={(p) => void window.libreraApi.revealFile(p)}
              onDownloadRemote={handleDownloadRemoteEntry}
              onScanRemoteCatalog={handleScanRemoteCatalog}
              onCancelSync={handleCancelSync}
            />
          )}

          {tab === 'bookmarks' && (
            <BookmarksHighlightsView
              books={books}
              bookmarks={bookmarks}
              annotations={annotations}
              onJumpToLocation={handleJumpToLocation}
              onDeleteBookmark={async (bm) => {
                await window.libreraApi.removeBookmark(bm.t, bm.path);
                await refreshLocalState(true);
                showToast('Deleted bookmark across device files');
              }}
              onDeleteAnnotation={async (ann) => {
                await window.libreraApi.removeAnnotation(ann.t, ann.path);
                await refreshLocalState(true);
                showToast('Deleted highlight across device files');
              }}
            />
          )}

          {tab === 'sync' && (
            <WebDavSyncView
              config={config}
              account={account}
              devices={devices}
              logs={logs}
              isBusy={isBusy}
              onSaveAccount={async (patch: Partial<WebDavAccountConfig>) => {
                const saved = await window.libreraApi.webdavSaveAccount(patch);
                setAccount(saved);
                showToast('✨ WebDAV account saved securely');
              }}
              onClearAccount={async () => {
                await window.libreraApi.webdavClearAccount();
                setAccount(null);
                showToast('Signed out from WebDAV');
              }}
              onUpdateConfig={handleUpdateConfig}
              onSyncNow={handleSyncNow}
              onCancelSync={handleCancelSync}
              onImportKoodoZip={async () => {
                const res = await window.libreraApi.koodoImportBackupZip();
                if (res) {
                  await refreshLocalState(true);
                  showToast(`🌸 Koodo import: +${res.booksImported} books, +${res.bookmarksImported} bookmarks`);
                }
                return res;
              }}
              onImportKoodoWebDav={async (subFolder: string) => {
                const res = await window.libreraApi.koodoImportWebDav(subFolder);
                await refreshLocalState(true);
                showToast(
                  res.ok
                    ? `🌸 Koodo WebDAV: +${res.booksImported} books`
                    : `✕ Koodo WebDAV failed`
                );
                return res;
              }}
              onRefreshDevices={async () => {
                setDevices(await window.libreraApi.webdavListDevices());
              }}
            />
          )}
        </main>
      </div>

      {editingBook && (
        <BookDetailModal
          book={editingBook}
          allTags={allTags}
          onClose={() => setEditingBook(null)}
          onSaveMetadata={handleSaveMetadata}
          onSetTags={handleSetTags}
          onCreateTag={handleCreateTag}
          onOpenRendition={(b, r) => {
            setEditingBook(null);
            handleOpenBook(b, r);
          }}
          onDownloadRendition={handleDownloadRendition}
          onUploadRendition={handleUploadRendition}
          onExportSidecar={handleExportSidecar}
          onRevealFile={(p) => void window.libreraApi.revealFile(p)}
        />
      )}

      {readingState && (
        <ReaderView
          book={readingState.book}
          rendition={readingState.rendition}
          settings={config.readerSettings}
          initialLocation={readingState.initialLocation}
          onUpdateSettings={handleUpdateReaderSettings}
          onClose={handleCloseReader}
          onToast={showToast}
        />
      )}

      {toast && <div className="toast-bar">{toast}</div>}
    </div>
  );
};
