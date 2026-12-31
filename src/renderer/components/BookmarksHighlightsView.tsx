import React, { useMemo, useState } from 'react';
import type { BookRecord, LibreraAnnotation, LibreraBookmark } from '../../shared/types';

interface Props {
  books: BookRecord[];
  bookmarks: LibreraBookmark[];
  annotations: LibreraAnnotation[];
  onJumpToLocation: (fileName: string, target: { p: number; cfi?: string; page?: number }) => void;
  onDeleteBookmark: (bm: LibreraBookmark) => Promise<void>;
  onDeleteAnnotation: (ann: LibreraAnnotation) => Promise<void>;
}

function baseName(p: string): string {
  const clean = (p || '').replace(/^internal-storage:/i, '').replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export const BookmarksHighlightsView: React.FC<Props> = ({
  books,
  bookmarks,
  annotations,
  onJumpToLocation,
  onDeleteBookmark,
  onDeleteAnnotation,
}) => {
  const [filterType, setFilterType] = useState<'all' | 'bookmark' | 'highlight' | 'underline' | 'strikeout'>('all');
  const [search, setSearch] = useState('');

  const bookTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of books) {
      for (const r of b.renditions) {
        map.set(r.fileName.toLowerCase(), b.title);
      }
    }
    return map;
  }, [books]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const merged: Array<{
      id: string;
      kind: 'bookmark' | 'highlight' | 'underline' | 'strikeout';
      fileName: string;
      bookTitle: string;
      text: string;
      p: number;
      t: number;
      color?: string;
      deviceId?: string;
      cfi?: string;
      page?: number;
      rawBm?: LibreraBookmark;
      rawAnn?: LibreraAnnotation;
    }> = [];

    for (const bm of bookmarks) {
      const fn = baseName(bm.path);
      merged.push({
        id: `bm-${bm.t}-${fn}`,
        kind: 'bookmark',
        fileName: fn,
        bookTitle: bookTitleMap.get(fn.toLowerCase()) ?? fn,
        text: bm.text,
        p: bm.p,
        t: bm.t,
        deviceId: bm.deviceId,
        rawBm: bm,
      });
    }
    for (const ann of annotations) {
      const fn = baseName(ann.path);
      const kind = ann.type === 1 ? 'underline' : ann.type === 2 ? 'strikeout' : 'highlight';
      merged.push({
        id: `ann-${ann.t}-${fn}`,
        kind,
        fileName: fn,
        bookTitle: bookTitleMap.get(fn.toLowerCase()) ?? fn,
        text: ann.text,
        p: ann.p,
        t: ann.t,
        color: ann.color,
        deviceId: ann.deviceId,
        cfi: ann.cfi,
        page: ann.page,
        rawAnn: ann,
      });
    }

    return merged
      .filter((r) => {
        if (filterType !== 'all' && r.kind !== filterType) return false;
        if (q && !`${r.bookTitle} ${r.text} ${r.fileName} ${r.deviceId ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => b.t - a.t);
  }, [bookmarks, annotations, bookTitleMap, filterType, search]);

  return (
    <>
      <div className="toolbar">
        <input
          style={{ flex: '1 1 220px' }}
          placeholder="Search bookmarks, highlights, book titles, or device ID..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {(['all', 'bookmark', 'highlight', 'underline', 'strikeout'] as const).map((k) => (
          <button key={k} className={`chip ${filterType === k ? 'active' : ''}`} onClick={() => setFilterType(k)}>
            {k.toUpperCase()}
          </button>
        ))}
      </div>

      <div className="scroll-body">
        {rows.length === 0 ? (
          <div className="empty-state">
            🌸 No bookmarks or highlights yet. Select text or press <strong>+ Bookmark</strong> inside the reader, or sync your Android Librera profile!
          </div>
        ) : (
          rows.map((r) => (
            <div key={r.id} className="panel" style={{ padding: 6, marginBottom: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                  <span
                    className={`badge ${r.kind === 'bookmark' ? 'badge-indigo' : 'badge-pending'}`}
                    style={r.color && r.kind !== 'bookmark' ? { background: r.color, color: '#000' } : undefined}
                  >
                    {r.kind === 'bookmark' ? '🌸 BOOKMARK' : `✨ ${r.kind.toUpperCase()}`}
                  </span>
                  <strong>{r.bookTitle}</strong>
                  <span className="badge">{Math.round(r.p * 100)}%</span>
                  {r.deviceId && <span className="badge badge-slate">{r.deviceId}</span>}
                  {r.cfi && <span className="badge">CFI</span>}
                </div>
                <div style={{ display: 'flex', gap: 3 }}>
                  <button
                    className="btn-xs btn-primary"
                    onClick={() => onJumpToLocation(r.fileName, { p: r.p, cfi: r.cfi, page: r.page })}
                  >
                    Jump
                  </button>
                  <button
                    className="btn-xs btn-danger"
                    onClick={() =>
                      void (r.rawBm ? onDeleteBookmark(r.rawBm) : r.rawAnn ? onDeleteAnnotation(r.rawAnn) : undefined)
                    }
                  >
                    Delete
                  </button>
                </div>
              </div>
              <div style={{ fontSize: 12, paddingLeft: 4, borderLeft: '3px solid #2e1a47' }}>{r.text || '(No excerpt)'}</div>
              <div style={{ fontSize: 10, color: '#555', marginTop: 3, fontFamily: 'var(--font-mono)' }}>
                {r.fileName} · {new Date(r.t).toLocaleString()}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
};
