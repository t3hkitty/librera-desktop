import React, { useEffect, useState } from 'react';
import type {
  AppConfig,
  DeviceInfo,
  KoodoImportResult,
  SyncLogEvent,
  SyncMode,
  WebDavAccountConfig,
  WebDavAccountPublic,
  WebDavDiagnosticsResult,
} from '../../shared/types';

interface Props {
  config: AppConfig;
  account: WebDavAccountPublic | null;
  devices: DeviceInfo[];
  logs: SyncLogEvent[];
  isBusy: boolean;
  onSaveAccount: (patch: Partial<WebDavAccountConfig>) => Promise<void>;
  onClearAccount: () => Promise<void>;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onSyncNow: (mode?: SyncMode) => Promise<void>;
  onCancelSync: () => Promise<void>;
  onImportKoodoZip: () => Promise<KoodoImportResult | null>;
  onImportKoodoWebDav: (subFolder: string) => Promise<KoodoImportResult>;
  onRefreshDevices: () => Promise<void>;
}

export const WebDavSyncView: React.FC<Props> = ({
  config,
  account,
  devices,
  logs,
  isBusy,
  onSaveAccount,
  onClearAccount,
  onUpdateConfig,
  onSyncNow,
  onCancelSync,
  onImportKoodoZip,
  onImportKoodoWebDav,
  onRefreshDevices,
}) => {
  const [baseUrl, setBaseUrl] = useState(account?.baseUrl ?? '');
  const [remoteFolder, setRemoteFolder] = useState(account?.remoteFolder ?? 'Librera');
  const [username, setUsername] = useState(account?.username ?? '');
  const [password, setPassword] = useState('');
  const [allowInsecureTls, setAllowInsecureTls] = useState(account?.allowInsecureTls ?? false);
  const [timeoutMs, setTimeoutMs] = useState(account?.timeoutMs ?? 30000);
  const [idleTimeoutMs, setIdleTimeoutMs] = useState(account?.idleTimeoutMs ?? 25000);
  const [maxRetries, setMaxRetries] = useState(account?.maxRetries ?? 4);
  const [chunkMb, setChunkMb] = useState(Math.max(1, Math.round((account?.chunkSizeBytes ?? 2 * 1024 * 1024) / (1024 * 1024))));
  const [requestDelayMs, setRequestDelayMs] = useState(account?.requestDelayMs ?? 150);
  const [retryOn409, setRetryOn409] = useState(account?.retryOn409 ?? true);
  const [conditionalPutFallback, setConditionalPutFallback] = useState(account?.conditionalPutFallback ?? true);

  const [diag, setDiag] = useState<WebDavDiagnosticsResult | null>(null);
  const [diagRunning, setDiagRunning] = useState(false);
  const [diagError, setDiagError] = useState('');
  const [koodoFolder, setKoodoFolder] = useState('KoodoReader');
  const [koodoStatus, setKoodoStatus] = useState<KoodoImportResult | null>(null);
  const [deviceIdDraft, setDeviceIdDraft] = useState(config.deviceId);
  const [profileNameDraft, setProfileNameDraft] = useState(config.profileName);

  useEffect(() => {
    if (account) {
      setBaseUrl(account.baseUrl);
      setRemoteFolder(account.remoteFolder);
      setUsername(account.username);
      setAllowInsecureTls(account.allowInsecureTls);
      setTimeoutMs(account.timeoutMs);
      setIdleTimeoutMs(account.idleTimeoutMs);
      setMaxRetries(account.maxRetries);
      setChunkMb(Math.max(1, Math.round(account.chunkSizeBytes / (1024 * 1024))));
      setRequestDelayMs(account.requestDelayMs);
      setRetryOn409(account.retryOn409);
      setConditionalPutFallback(account.conditionalPutFallback);
    }
  }, [account]);

  const applyFileJumpPreset = () => {
    setRemoteFolder('kittlib/Librera');
    setTimeoutMs(45000);
    setIdleTimeoutMs(30000);
    setMaxRetries(5);
    setChunkMb(2);
    setRequestDelayMs(150);
    setRetryOn409(true);
    setConditionalPutFallback(true);
  };

  const handleSave = async () => {
    await onSaveAccount({
      baseUrl: baseUrl.trim(),
      remoteFolder: remoteFolder.trim(),
      username: username.trim(),
      password: password || undefined,
      allowInsecureTls,
      timeoutMs: Math.max(5000, Number(timeoutMs) || 30000),
      idleTimeoutMs: Math.max(5000, Number(idleTimeoutMs) || 25000),
      maxRetries: Math.max(0, Math.min(8, Number(maxRetries) || 4)),
      chunkSizeBytes: Math.max(1, Number(chunkMb) || 2) * 1024 * 1024,
      requestDelayMs: Math.max(0, Number(requestDelayMs) || 0),
      retryOn409,
      conditionalPutFallback,
    });
    setPassword('');
    await onUpdateConfig({
      deviceId: deviceIdDraft.trim(),
      profileName: profileNameDraft.trim() || 'Librera',
    });
  };

  const handleRunDiagnostics = async () => {
    setDiagRunning(true);
    setDiagError('');
    setDiag(null);
    try {
      await handleSave();
      const res = await window.libreraApi.webdavDiagnose();
      setDiag(res);
    } catch (err) {
      setDiagError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiagRunning(false);
    }
  };

  return (
    <div className="scroll-body">
      <div className="dual-pane">
        {/* Account & FileJump Tuning */}
        <div className="panel panel-amber">
          <div className="panel-title">
            <span>🔄 WebDAV Account & FileJump Hardening</span>
            <button className="btn-xs btn-indigo btn-primary" onClick={applyFileJumpPreset}>
              ⚡ FileJump (davjump:kittlib) Preset
            </button>
          </div>

          <div className="form-grid">
            <div className="form-field full">
              <label>WebDAV Server URL (davRoot)</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://your-filejump-webdav-endpoint/dav/"
              />
            </div>
            <div className="form-field">
              <label>Remote Folder (appended to URL)</label>
              <input
                value={remoteFolder}
                onChange={(e) => setRemoteFolder(e.target.value)}
                placeholder="kittlib/Librera or Librera"
              />
            </div>
            <div className="form-field">
              <label>Librera Profile Name</label>
              <input value={profileNameDraft} onChange={(e) => setProfileNameDraft(e.target.value)} />
            </div>
            <div className="form-field">
              <label>Username</label>
              <input value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="form-field">
              <label>Password {account?.hasPassword ? '(saved encrypted)' : ''}</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={account?.hasPassword ? 'Leave blank to keep saved password' : 'Enter password'}
              />
            </div>
            <div className="form-field full">
              <label>Windows Device Folder ID (writes only to this folder)</label>
              <input value={deviceIdDraft} onChange={(e) => setDeviceIdDraft(e.target.value)} />
            </div>
            <div className="form-field">
              <label>Request Timeout (ms)</label>
              <input type="number" value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))} />
            </div>
            <div className="form-field">
              <label>Idle Socket Timeout (ms)</label>
              <input type="number" value={idleTimeoutMs} onChange={(e) => setIdleTimeoutMs(Number(e.target.value))} />
            </div>
            <div className="form-field">
              <label>Chunk Size (MiB, Range resume)</label>
              <input type="number" min={1} max={16} value={chunkMb} onChange={(e) => setChunkMb(Number(e.target.value))} />
            </div>
            <div className="form-field">
              <label>Request Pacing Delay (ms)</label>
              <input type="number" min={0} value={requestDelayMs} onChange={(e) => setRequestDelayMs(Number(e.target.value))} />
            </div>
            <div className="form-field">
              <label>Max Retries</label>
              <input type="number" min={0} max={8} value={maxRetries} onChange={(e) => setMaxRetries(Number(e.target.value))} />
            </div>
            <div className="form-field">
              <label>Default Sync Mode</label>
              <select
                value={config.syncMode}
                onChange={(e) => void onUpdateConfig({ syncMode: e.target.value as SyncMode })}
              >
                <option value="metadata-first">Metadata-First (Recommended, FileJump-safe)</option>
                <option value="full-mirror">Full 3-Way Mirror (Books + Profile)</option>
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8, fontSize: 11, fontWeight: 700 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={retryOn409} onChange={(e) => setRetryOn409(e.target.checked)} />
              Auto-recover HTTP 409 conflicts
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={conditionalPutFallback}
                onChange={(e) => setConditionalPutFallback(e.target.checked)}
              />
              Conditional PUT fallback (If-Match/If-None-Match)
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={allowInsecureTls}
                onChange={(e) => setAllowInsecureTls(e.target.checked)}
              />
              Allow self-signed TLS
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={config.autoSyncOnClose}
                onChange={(e) => void onUpdateConfig({ autoSyncOnClose: e.target.checked })}
              />
              Auto-sync profile on book close
            </label>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
            <button className="btn-primary" onClick={() => void handleSave()}>
              💾 Save Config
            </button>
            <button className="btn-mint" disabled={diagRunning || !baseUrl.trim()} onClick={() => void handleRunDiagnostics()}>
              {diagRunning ? '🐾 Probing...' : '🧪 Run 6-Step Diagnostics'}
            </button>
            <button className="btn-amber" disabled={isBusy || !account} onClick={() => void onSyncNow('metadata-first')}>
              ↻ Sync Profile Now
            </button>
            <button disabled={isBusy || !account} onClick={() => void onSyncNow('full-mirror')}>
              ⇄ Full Mirror
            </button>
            {isBusy && (
              <button className="btn-danger" onClick={() => void onCancelSync()}>
                ■ Cancel
              </button>
            )}
            {account && (
              <button className="btn-danger" onClick={() => void onClearAccount()}>
                Sign Out
              </button>
            )}
          </div>
        </div>

        {/* Diagnostics + Device Roster */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="panel">
            <div className="panel-title">
              <span>🧪 6-Step WebDAV Diagnostics</span>
              {diag && (
                <span className={`badge ${diag.ok ? 'badge-ready' : 'badge-pending'}`}>
                  {diag.ok ? '✨ ALL OK' : '⏳ ISSUES FOUND'}
                </span>
              )}
            </div>
            {diagError && (
              <div className="badge" style={{ background: '#fecaca', whiteSpace: 'normal', width: '100%' }}>
                ✕ {diagError}
              </div>
            )}
            {!diag && !diagError && (
              <div style={{ fontSize: 12, color: '#555' }}>
                Click <strong>Run 6-Step Diagnostics</strong> to probe TLS, auth, Depth-1 XML parsing, <code>MKCOL</code>/409 behavior, chunked <code>Range</code> support, and ETag round-trip without touching your library files.
              </div>
            )}
            {diag && (
              <>
                {diag.steps.map((s) => (
                  <div
                    key={s.step}
                    style={{
                      display: 'flex',
                      gap: 6,
                      alignItems: 'flex-start',
                      border: '1px solid #000',
                      padding: '3px 6px',
                      marginBottom: 3,
                      background: s.status === 'pass' ? '#dcfce7' : s.status === 'warn' ? '#fef9c3' : '#fee2e2',
                      fontSize: 11,
                    }}
                  >
                    <strong>{s.status === 'pass' ? '✨' : s.status === 'warn' ? '⏳' : '✕'}</strong>
                    <div>
                      <strong>
                        {s.step}. {s.name}
                      </strong>{' '}
                      <span style={{ opacity: 0.7 }}>({s.durationMs}ms)</span>
                      <div>{s.detail}</div>
                    </div>
                  </div>
                ))}
                <div style={{ marginTop: 4, fontSize: 10, fontFamily: 'var(--font-mono)' }}>
                  ETag:{String(diag.capabilities.supportsEtag)} · Range206:{String(diag.capabilities.supportsRangeGet)} · ConditionalPUT:{String(diag.capabilities.supportsConditionalPut)} · MKCOL-409:{String(diag.capabilities.mkcolReturned409)} · XML:{diag.capabilities.xmlPrefixDetected}
                </div>
              </>
            )}
          </div>

          <div className="panel">
            <div className="panel-title">
              <span>📱 Synced Librera Devices (<code>profile.{config.profileName}/device.*</code>)</span>
              <button className="btn-xs" onClick={() => void onRefreshDevices()}>
                ↻ Refresh
              </button>
            </div>
            {devices.length === 0 ? (
              <div style={{ fontSize: 12, color: '#555' }}>
                No device folders found locally yet. Save progress or sync with Android Librera to see devices here.
              </div>
            ) : (
              devices.map((d) => (
                <div
                  key={d.deviceId}
                  style={{
                    border: '1px solid #000',
                    padding: '4px 6px',
                    marginBottom: 4,
                    background: d.isCurrentDevice ? '#fffbeb' : '#f5f5ff',
                    fontSize: 11,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800 }}>
                    <span>
                      {d.isCurrentDevice ? '💻 ' : '📱 '}
                      {d.deviceId}
                    </span>
                    <span className="badge badge-indigo">{d.isCurrentDevice ? 'THIS PC' : 'SIBLING'}</span>
                  </div>
                  <div>
                    Progress: {d.progressCount} · Bookmarks: {d.bookmarkCount} · Highlights: {d.annotationCount} · Favs: {d.favoriteCount} · Tags: {d.tagCount}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Koodo Reader Import Bridge */}
      <div className="panel">
        <div className="panel-title">
          <span>🌸 Koodo Reader Import Bridge (Backup ZIP / WebDAV → Librera JSON + Books/)</span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <button className="btn-primary" onClick={() => void onImportKoodoZip().then((r) => r && setKoodoStatus(r))}>
            Import Koodo data.zip Backup
          </button>
          <input
            style={{ width: 160 }}
            value={koodoFolder}
            onChange={(e) => setKoodoFolder(e.target.value)}
            placeholder="KoodoReader"
          />
          <button
            className="btn-amber"
            disabled={!account}
            onClick={() => void onImportKoodoWebDav(koodoFolder).then(setKoodoStatus)}
          >
            Pull from Koodo WebDAV Folder
          </button>
        </div>
        {koodoStatus && (
          <div style={{ marginTop: 6, fontSize: 11, fontFamily: 'var(--font-mono)' }}>
            <strong>{koodoStatus.ok ? '✨ Imported:' : '✕ Failed:'}</strong> books={koodoStatus.booksImported} (skipped {koodoStatus.booksSkipped}), progress={koodoStatus.progressImported}, bookmarks={koodoStatus.bookmarksImported}, highlights={koodoStatus.annotationsImported}
            {koodoStatus.warnings.length > 0 && (
              <div style={{ color: '#9a3412', marginTop: 3 }}>Warnings: {koodoStatus.warnings.join(' | ')}</div>
            )}
          </div>
        )}
      </div>

      {/* Live Sync Log Console */}
      <div className="panel panel-slate">
        <div className="panel-title" style={{ color: '#fffbeb', borderColor: '#4b4b6b' }}>
          <span>🐾 Live WebDAV Transfer Log</span>
          <span className="badge badge-indigo">{logs.length} events</span>
        </div>
        <div className="log-console">
          {logs.length === 0 ? (
            <span className="log-info">Ready. Zero blocking WebDAV requests ran on startup.</span>
          ) : (
            logs.slice(-120).map((evt, i) => (
              <div key={`${evt.ts}-${i}`} className={`log-${evt.level}`}>
                [{evt.ts.slice(11, 19)}] [{evt.stage}] {evt.message}
                {evt.bytesTotal && evt.bytesDone !== undefined
                  ? ` (${Math.round((evt.bytesDone / evt.bytesTotal) * 100)}%)`
                  : ''}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
