import React, { useEffect, useState } from 'react';
import type { AppConfig, RemoteCatalogCache, WebDavEntry } from '../../shared/types';

interface Props {
  config: AppConfig;
  catalogCache: RemoteCatalogCache | null;
  hasWebDavAccount: boolean;
  isBusy: boolean;
  onAddWatchedFolder: () => Promise<void>;
  onRemoveWatchedFolder: (folder: string) => Promise<void>;
  onChangeSyncRoot: () => Promise<void>;
  onRescanLocal: () => Promise<void>;
  onRevealPath: (p: string) => void;
  onDownloadRemote: (entry: WebDavEntry) => Promise<void>;
  onScanRemoteCatalog: (rootSubFolder: string, resume: boolean) => Promise<void>;
  onCancelSync: () => Promise<void>;
}

export const FolderTreeView: React.FC<Props> = ({
  config,
  catalogCache,
  hasWebDavAccount,
  isBusy,
  onAddWatchedFolder,
  onRemoveWatchedFolder,
  onChangeSyncRoot,
  onRescanLocal,
  onRevealPath,
  onDownloadRemote,
  onScanRemoteCatalog,
  onCancelSync,
}) => {
  const [remotePath, setRemotePath] = useState('');
  const [remoteEntries, setRemoteEntries] = useState<WebDavEntry[]>([]);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [scanTarget, setScanTarget] = useState('Books');

  const fetchRemoteDir = async (rel: string) => {
    if (!hasWebDavAccount) return;
    setLoadingRemote(true);
    setRemoteError('');
    try {
      const items = await window.libreraApi.webdavListRemoteFolder(rel);
      setRemotePath(rel);
      setRemoteEntries(items);
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRemote(false);
    }
  };

  useEffect(() => {
    // Lazy fetch only when user explicitly opens the Folders tab — never on app startup!
    if (hasWebDavAccount && remoteEntries.length === 0 && !remoteError) {
      void fetchRemoteDir('');
    }
  }, [hasWebDavAccount]);

  const goParent = () => {
    if (!remotePath) return;
    const idx = remotePath.lastIndexOf('/');
    const parent = idx >= 0 ? remotePath.slice(0, idx) : '';
    void fetchRemoteDir(parent);
  };

  return (
    <div className="scroll-body">
      <div className="dual-pane">
        {/* Local Watched Folders */}
        <div className="panel">
          <div className="panel-title">
            <span>💾 Local Library Folders</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button className="btn-xs btn-primary" onClick={() => void onAddWatchedFolder()}>
                + Add Folder
              </button>
              <button className="btn-xs" onClick={() => void onRescanLocal()}>
                ↻ Rescan
              </button>
            </div>
          </div>

          <div
            style={{
              border: '2px solid #000',
              background: '#fffbeb',
              padding: 6,
              marginBottom: 8,
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 800, marginBottom: 2 }}>
              ✨ Active Librera Sync Root (synced JSON + Books/)
            </div>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, wordBreak: 'break-all', marginBottom: 4 }}>
              {config.syncRootDir}
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button className="btn-xs" onClick={() => void onChangeSyncRoot()}>
                Change Root
              </button>
              <button className="btn-xs" onClick={() => onRevealPath(config.syncRootDir)}>
                📂 Open
              </button>
            </div>
          </div>

          <div style={{ fontWeight: 800, fontSize: 11, marginBottom: 4 }}>Extra Watched Folders</div>
          {config.watchedFolders.length === 0 ? (
            <div style={{ fontSize: 12, color: '#555', padding: '6px 0' }}>
              No extra local folders added yet. Books inside your Sync Root <code>Books/</code> folder are always included.
            </div>
          ) : (
            config.watchedFolders.map((folder) => (
              <div
                key={folder}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  border: '1px solid #000',
                  padding: '4px 6px',
                  marginBottom: 4,
                  background: '#f5f5ff',
                }}
              >
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, wordBreak: 'break-all' }}>{folder}</span>
                <div style={{ display: 'flex', gap: 3 }}>
                  <button className="btn-xs" onClick={() => onRevealPath(folder)}>
                    📂
                  </button>
                  <button className="btn-xs btn-danger" onClick={() => void onRemoveWatchedFolder(folder)}>
                    Remove
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Remote Lazy WebDAV Folder Browser */}
        <div className="panel">
          <div className="panel-title">
            <span>⏳ Remote WebDAV Browser (Lazy Depth-1)</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button className="btn-xs" disabled={!hasWebDavAccount || !remotePath || loadingRemote} onClick={goParent}>
                ↑ Up
              </button>
              <button
                className="btn-xs btn-primary"
                disabled={!hasWebDavAccount || loadingRemote}
                onClick={() => void fetchRemoteDir(remotePath)}
              >
                {loadingRemote ? '🐾 ...' : '↻ Load Folder'}
              </button>
            </div>
          </div>

          {!hasWebDavAccount ? (
            <div className="badge badge-pending" style={{ width: '100%', padding: 8 }}>
              ⏳ Configure WebDAV in the WebDAV Sync tab to browse FileJump / remote folders.
            </div>
          ) : (
            <>
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, marginBottom: 6 }}>
                <strong>/{remotePath || ''}</strong> (single-folder PROPFIND Depth: 1 — zero recursive startup crawls)
              </div>
              {remoteError && (
                <div className="badge" style={{ background: '#fecaca', width: '100%', marginBottom: 6, whiteSpace: 'normal' }}>
                  ✕ {remoteError}
                </div>
              )}
              <div style={{ maxHeight: 280, overflowY: 'auto', border: '1px solid #000' }}>
                {remoteEntries.length === 0 && !loadingRemote ? (
                  <div style={{ padding: 8, fontSize: 12, color: '#555' }}>Empty folder or not loaded yet.</div>
                ) : (
                  <table className="data-table" style={{ border: 'none' }}>
                    <tbody>
                      {remoteEntries.map((entry) => (
                        <tr key={entry.path}>
                          <td style={{ cursor: entry.isFolder ? 'pointer' : 'default' }} onClick={() => entry.isFolder && void fetchRemoteDir(entry.path)}>
                            {entry.isFolder ? '📁 ' : '📄 '}
                            <strong>{entry.name}</strong>
                          </td>
                          <td style={{ width: 80, fontSize: 11 }}>
                            {entry.isFolder ? 'DIR' : `${(entry.size / 1024).toFixed(0)} KB`}
                          </td>
                          <td style={{ width: 84 }}>
                            {entry.isFolder ? (
                              <button className="btn-xs" onClick={() => void fetchRemoteDir(entry.path)}>
                                Open
                              </button>
                            ) : (
                              <button className="btn-xs btn-amber" onClick={() => void onDownloadRemote(entry)}>
                                ↓ Pull
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Explicit Background Chunked Remote Catalog Scanner */}
      <div className="panel panel-amber">
        <div className="panel-title">
          <span>🐾 Chunked Remote Catalog Indexer (On-Demand Only — Never Blocks Startup)</span>
          {catalogCache && (
            <span className={`badge ${catalogCache.complete ? 'badge-ready' : 'badge-pending'}`}>
              {catalogCache.complete
                ? `✨ Complete (${catalogCache.books.length} files)`
                : `⏳ ${catalogCache.pendingFolders.length} folders pending`}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <label style={{ fontWeight: 800, fontSize: 11 }}>Remote Subfolder:</label>
          <input value={scanTarget} onChange={(e) => setScanTarget(e.target.value)} style={{ width: 180 }} placeholder="Books" />
          <button
            className="btn-primary"
            disabled={!hasWebDavAccount || isBusy}
            onClick={() => void onScanRemoteCatalog(scanTarget, false)}
          >
            Start Fresh Scan
          </button>
          <button
            className="btn-mint"
            disabled={!hasWebDavAccount || isBusy || !catalogCache || catalogCache.complete}
            onClick={() => void onScanRemoteCatalog(scanTarget, true)}
          >
            Resume Checkpoint
          </button>
          {isBusy && (
            <button className="btn-danger" onClick={() => void onCancelSync()}>
              ■ Cancel & Save Checkpoint
            </button>
          )}
        </div>
        {catalogCache && (
          <div style={{ marginTop: 6, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
            Scanned folders: {catalogCache.scannedFolders.length} · Cached files: {catalogCache.books.length} · Pending queue: {catalogCache.pendingFolders.length}
            {catalogCache.updatedAt ? ` · Last checkpoint: ${new Date(catalogCache.updatedAt).toLocaleString()}` : ''}
          </div>
        )}
      </div>
    </div>
  );
};
