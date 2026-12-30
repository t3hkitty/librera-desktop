import React, { useEffect, useMemo, useState } from 'react';
import type { BookRecord, BookRendition } from '../../shared/types';

export type GroupByOption =
  | 'none'
  | 'author'
  | 'series'
  | 'genre'
  | 'tag'
  | 'language'
  | 'publisher'
  | 'ext'
  | 'year'
  | 'status';

export type SortByOption = 'title' | 'author' | 'series' | 'filename' | 'size' | 'modified' | 'progress' | 'ext';
export type ViewModeOption = 'grid' | 'list' | 'condensed' | 'covers';

interface Props {
  books: BookRecord[];
  allTags: string[];
  sectionMode: 'library' | 'recent' | 'favorites' | 'tags';
  onOpenBook: (book: BookRecord, rendition?: BookRendition) => void;
  onEditBook: (book: BookRecord) => void;
  onToggleFavorite: (book: BookRecord) => Promise<void>;
  onToggleExcluded: (book: BookRecord) => Promise<void>;
  onMarkRead: (book: BookRecord) => Promise<void>;
  onResetProgress: (book: BookRecord) => Promise<void>;
  onDownloadBook: (rendition: BookRendition) => Promise<void>;
  onUploadBook: (rendition: BookRendition) => Promise<void>;
  onRevealFile: (localPath: string) => void;
  onExportSidecar: (book: BookRecord) => Promise<void>;
  onRescan: () => Promise<void>;
  onImportFiles: () => Promise<void>;
  onCreateTag: (tag: string) => Promise<void>;
  onDeleteTag: (tag: string) => Promise<void>;
}

const CoverThumb: React.FC<{ book: BookRecord; fallbackOnly?: boolean }> = ({ book, fallbackOnly }) => {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let mounted = true;
    if (!book.coverPath || fallbackOnly) {
      setUrl(null);
      return;
    }
    window.libreraApi.getCoverDataUrl(book.coverPath).then((res) => {
      if (mounted) setUrl(res);
    });
    return () => {
      mounted = false;
    };
  }, [book.coverPath, fallbackOnly]);

  if (url) return <img src={url} alt={book.title} />;
  return (
    <div className="book-cover-fallback">
      <div style={{ fontSize: 10, opacity: 0.75, marginBottom: 4 }}>{book.ext.toUpperCase()}</div>
      {book.title}
    </div>
  );
};

function bookStatusLabel(b: BookRecord): string {
  if (b.progress >= 0.99) return 'Finished';
  if (b.progress > 0.01) return 'Reading';
  return 'Unread';
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export const LibraryView: React.FC<Props> = ({
  books,
  allTags,
  sectionMode,
  onOpenBook,
  onEditBook,
  onToggleFavorite,
  onToggleExcluded,
  onMarkRead,
  onResetProgress,
  onDownloadBook,
  onUploadBook,
  onRevealFile,
  onExportSidecar,
  onRescan,
  onImportFiles,
  onCreateTag,
  onDeleteTag,
}) => {
  const [search, setSearch] = useState('');
  const [groupBy, setGroupBy] = useState<GroupByOption>('none');
  const [sortBy, setSortBy] = useState<SortByOption>(sectionMode === 'recent' ? 'modified' : 'title');
  const [sortAsc, setSortAsc] = useState(sectionMode !== 'recent');
  const [viewMode, setViewMode] = useState<ViewModeOption>('grid');
  const [statusFilter, setStatusFilter] = useState<'all' | 'unread' | 'reading' | 'finished'>('all');
  const [syncFilter, setSyncFilter] = useState<'all' | 'local' | 'cloud-only'>('all');
  const [extFilter, setExtFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [showExcluded, setShowExcluded] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');

  useEffect(() => {
    if (sectionMode === 'recent') {
      setSortBy('modified');
      setSortAsc(false);
    }
  }, [sectionMode]);

  const availableExts = useMemo(() => {
    const set = new Set<string>();
    for (const b of books) for (const r of b.renditions) set.add(r.ext);
    return Array.from(set).sort();
  }, [books]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = books.filter((b) => {
      if (!showExcluded && b.isExcluded) return false;
      if (sectionMode === 'favorites' && !b.isFavorite) return false;
      if (sectionMode === 'recent' && !b.isRecent && b.progressTime === 0) return false;
      if (statusFilter === 'unread' && b.progress > 0.01) return false;
      if (statusFilter === 'reading' && (b.progress <= 0.01 || b.progress >= 0.99)) return false;
      if (statusFilter === 'finished' && b.progress < 0.99) return false;
      if (syncFilter === 'local' && b.syncState === 'cloud-only') return false;
      if (syncFilter === 'cloud-only' && b.syncState !== 'cloud-only') return false;
      if (extFilter !== 'all' && !b.renditions.some((r) => r.ext === extFilter)) return false;
      if (tagFilter !== 'all' && !b.tags.includes(tagFilter)) return false;
      if (q) {
        const hay = `${b.title} ${b.author} ${b.series} ${b.primaryFileName} ${b.genre} ${b.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      let cmp = 0;
      if (sectionMode === 'recent' && sortBy === 'modified') {
        cmp = a.recentTime - b.recentTime;
      } else {
        switch (sortBy) {
          case 'title':
            cmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
            break;
          case 'author':
            cmp = a.author.localeCompare(b.author, undefined, { sensitivity: 'base' });
            break;
          case 'series':
            cmp =
              a.series.localeCompare(b.series, undefined, { sensitivity: 'base' }) ||
              (a.seriesIndex ?? 9999) - (b.seriesIndex ?? 9999);
            break;
          case 'filename':
            cmp = a.primaryFileName.localeCompare(b.primaryFileName, undefined, { sensitivity: 'base' });
            break;
          case 'size':
            cmp = a.size - b.size;
            break;
          case 'modified':
            cmp = a.modified - b.modified;
            break;
          case 'progress':
            cmp = a.progress - b.progress;
            break;
          case 'ext':
            cmp = a.ext.localeCompare(b.ext);
            break;
        }
      }
      return sortAsc ? cmp : -cmp;
    });
    return list;
  }, [books, sectionMode, showExcluded, statusFilter, syncFilter, extFilter, tagFilter, search, sortBy, sortAsc]);

  const groups = useMemo(() => {
    if (groupBy === 'none') return [{ label: '', items: filtered }];
    const map = new Map<string, BookRecord[]>();
    const add = (k: string, b: BookRecord) => {
      const label = k || '(Unspecified)';
      const arr = map.get(label) ?? [];
      arr.push(b);
      map.set(label, arr);
    };
    for (const b of filtered) {
      switch (groupBy) {
        case 'author':
          add(b.author, b);
          break;
        case 'series':
          add(b.series, b);
          break;
        case 'genre':
          add(b.genre, b);
          break;
        case 'tag':
          if (b.tags.length === 0) add('(Untagged)', b);
          else for (const t of b.tags) add(`#${t}`, b);
          break;
        case 'language':
          add(b.language, b);
          break;
        case 'publisher':
          add(b.publisher, b);
          break;
        case 'ext':
          add(b.ext.toUpperCase(), b);
          break;
        case 'year':
          add(b.publishedYear, b);
          break;
        case 'status':
          add(bookStatusLabel(b), b);
          break;
      }
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, items]) => ({ label, items }));
  }, [filtered, groupBy]);

  const handleCreateTag = async () => {
    const t = newTagInput.trim();
    if (!t) return;
    await onCreateTag(t);
    setNewTagInput('');
  };

  return (
    <>
      <div className="toolbar">
        <input
          style={{ flex: '1 1 200px', minWidth: 160 }}
          placeholder="Search title, author, series, tag, filename..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupByOption)} title="Group by">
          <option value="none">Group: None</option>
          <option value="author">Group: Author</option>
          <option value="series">Group: Series</option>
          <option value="genre">Group: Genre</option>
          <option value="tag">Group: Tag</option>
          <option value="language">Group: Language</option>
          <option value="publisher">Group: Publisher</option>
          <option value="ext">Group: Extension</option>
          <option value="year">Group: Year</option>
          <option value="status">Group: Status</option>
        </select>
        <select value={sortBy} onChange={(e) => setSortBy(e.target.value as SortByOption)} title="Sort by">
          <option value="title">Sort: Title</option>
          <option value="author">Sort: Author</option>
          <option value="series">Sort: Series + #</option>
          <option value="filename">Sort: Filename</option>
          <option value="size">Sort: Size</option>
          <option value="modified">Sort: Date</option>
          <option value="progress">Sort: Progress</option>
          <option value="ext">Sort: Format</option>
        </select>
        <button className="btn-xs" onClick={() => setSortAsc((v) => !v)} title="Toggle sort direction">
          {sortAsc ? '↑ ASC' : '↓ DESC'}
        </button>
        <select value={viewMode} onChange={(e) => setViewMode(e.target.value as ViewModeOption)} title="View mode">
          <option value="grid">View: Grid</option>
          <option value="list">View: List</option>
          <option value="condensed">View: Condensed</option>
          <option value="covers">View: Covers</option>
        </select>
        <button className="btn-primary" onClick={() => void onImportFiles()}>
          + Import Books
        </button>
        <button onClick={() => void onRescan()}>↻ Rescan</button>
      </div>

      <div className="filter-strip">
        <span className="badge badge-indigo">💜 {filtered.length} books</span>
        {(['all', 'unread', 'reading', 'finished'] as const).map((st) => (
          <button key={st} className={`chip ${statusFilter === st ? 'active' : ''}`} onClick={() => setStatusFilter(st)}>
            {st.toUpperCase()}
          </button>
        ))}
        <button
          className={`chip ${syncFilter === 'local' ? 'active' : ''}`}
          onClick={() => setSyncFilter((v) => (v === 'local' ? 'all' : 'local'))}
        >
          ✨ Local
        </button>
        <button
          className={`chip ${syncFilter === 'cloud-only' ? 'active' : ''}`}
          onClick={() => setSyncFilter((v) => (v === 'cloud-only' ? 'all' : 'cloud-only'))}
        >
          ⏳ Cloud Only
        </button>
        {availableExts.length > 0 && (
          <select value={extFilter} onChange={(e) => setExtFilter(e.target.value)}>
            <option value="all">All formats</option>
            {availableExts.map((ext) => (
              <option key={ext} value={ext}>
                {ext.toUpperCase()}
              </option>
            ))}
          </select>
        )}
        <button
          className={`chip ${showExcluded ? 'active' : ''}`}
          onClick={() => setShowExcluded((v) => !v)}
        >
          🍙 Excluded
        </button>
      </div>

      {sectionMode === 'tags' && (
        <div className="filter-strip" style={{ background: '#eee6ff' }}>
          <button className={`chip ${tagFilter === 'all' ? 'active' : ''}`} onClick={() => setTagFilter('all')}>
            All Tags
          </button>
          {allTags.map((tag) => (
            <span key={tag} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <button className={`chip ${tagFilter === tag ? 'active' : ''}`} onClick={() => setTagFilter(tag)}>
                #{tag}
              </button>
              <button
                className="btn-xs btn-danger"
                title={`Delete tag #${tag}`}
                onClick={() => void onDeleteTag(tag)}
              >
                ×
              </button>
            </span>
          ))}
          <input
            style={{ width: 140, padding: '2px 6px' }}
            placeholder="New shelf tag..."
            value={newTagInput}
            onChange={(e) => setNewTagInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleCreateTag()}
          />
          <button className="btn-xs btn-amber" onClick={() => void handleCreateTag()}>
            + Create
          </button>
        </div>
      )}

      <div className="scroll-body">
        {filtered.length === 0 ? (
          <div className="empty-state">
            <div style={{ fontSize: 16, marginBottom: 6 }}>🐾 No books matched this view</div>
            <div style={{ fontSize: 12, marginBottom: 10 }}>
              Click <strong>+ Import Books</strong>, add local folders in the <strong>Folders</strong> tab, or run a chunked WebDAV catalog scan from <strong>WebDAV Sync</strong>.
            </div>
            <button className="btn-primary" onClick={() => void onImportFiles()}>
              + Import Books Now
            </button>
          </div>
        ) : (
          groups.map((grp) => (
            <div key={grp.label || '__all'}>
              {grp.label && (
                <div className="group-header">
                  <span>💜 {grp.label}</span>
                  <span>{grp.items.length}</span>
                </div>
              )}

              {viewMode === 'condensed' ? (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Title</th>
                      <th>Author</th>
                      <th>Formats</th>
                      <th>Progress</th>
                      <th>Sync</th>
                      <th>Size</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {grp.items.map((book) => {
                      const primaryR = book.renditions[0];
                      return (
                        <tr key={book.id}>
                          <td>
                            <strong style={{ cursor: 'pointer' }} onClick={() => onOpenBook(book)}>
                              {book.isFavorite ? '✨ ' : ''}
                              {book.title}
                            </strong>
                          </td>
                          <td>{book.author || '—'}</td>
                          <td>
                            <div className="pill-row">
                              {book.renditions.map((r) => (
                                <button
                                  key={r.fileName}
                                  className={`rendition-pill ${r.isLocal ? '' : 'remote'}`}
                                  onClick={() => (r.isLocal ? onOpenBook(book, r) : void onDownloadBook(r))}
                                  title={r.isLocal ? `Open ${r.fileName}` : `Download ${r.fileName}`}
                                >
                                  {r.ext}
                                </button>
                              ))}
                            </div>
                          </td>
                          <td style={{ width: 90 }}>{Math.round(book.progress * 100)}%</td>
                          <td>
                            {book.syncState === 'synced'
                              ? '✨ synced'
                              : book.syncState === 'local'
                                ? '💾 local'
                                : '⏳ cloud'}
                          </td>
                          <td>{formatBytes(book.size)}</td>
                          <td>
                            <div style={{ display: 'flex', gap: 3 }}>
                              {primaryR?.isLocal ? (
                                <button className="btn-xs btn-primary" onClick={() => onOpenBook(book)}>
                                  Read
                                </button>
                              ) : (
                                primaryR && (
                                  <button className="btn-xs btn-amber" onClick={() => void onDownloadBook(primaryR)}>
                                    ↓ Get
                                  </button>
                                )
                              )}
                              <button className="btn-xs" onClick={() => onEditBook(book)}>
                                Edit
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : viewMode === 'list' ? (
                grp.items.map((book) => {
                  const primaryR = book.renditions[0];
                  return (
                    <div key={book.id} className="list-row">
                      <div className="list-thumb" onClick={() => onOpenBook(book)}>
                        <CoverThumb book={book} />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div className="book-title" onClick={() => onOpenBook(book)}>
                          {book.isFavorite ? '✨ ' : ''}
                          {book.title}
                        </div>
                        <div className="book-author">
                          {book.author || 'Unknown author'}
                          {book.series ? ` · ${book.series}${book.seriesIndex ? ` #${book.seriesIndex}` : ''}` : ''}
                        </div>
                        <div className="pill-row" style={{ marginTop: 3 }}>
                          {book.renditions.map((r) => (
                            <button
                              key={r.fileName}
                              className={`rendition-pill ${r.isLocal ? '' : 'remote'}`}
                              onClick={() => (r.isLocal ? onOpenBook(book, r) : void onDownloadBook(r))}
                            >
                              {r.ext}
                              {r.isLocal ? '' : ' ↓'}
                            </button>
                          ))}
                          <span className={`badge ${book.syncState === 'cloud-only' ? 'badge-pending' : 'badge-ready'}`}>
                            {book.syncState === 'synced' ? '✨ synced' : book.syncState === 'local' ? '💾 local' : '⏳ cloud'}
                          </span>
                          <span className="badge">{Math.round(book.progress * 100)}%</span>
                          {book.bookmarkCount > 0 && <span className="badge">🌸 {book.bookmarkCount}</span>}
                          {book.tags.map((t) => (
                            <span key={t} className="badge badge-slate">
                              #{t}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                        {primaryR?.isLocal ? (
                          <button className="btn-xs btn-primary" onClick={() => onOpenBook(book)}>
                            📖 Read
                          </button>
                        ) : (
                          primaryR && (
                            <button className="btn-xs btn-amber" onClick={() => void onDownloadBook(primaryR)}>
                              ↓ Download
                            </button>
                          )
                        )}
                        <button className="btn-xs" onClick={() => void onToggleFavorite(book)}>
                          {book.isFavorite ? '★' : '☆'}
                        </button>
                        <button className="btn-xs" onClick={() => onEditBook(book)}>
                          ✎ Edit
                        </button>
                        {primaryR?.isLocal && (
                          <button className="btn-xs" onClick={() => void onUploadBook(primaryR)}>
                            ↑ Cloud
                          </button>
                        )}
                        <button className="btn-xs" onClick={() => void onExportSidecar(book)}>
                          .anymd
                        </button>
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className={viewMode === 'covers' ? 'cover-wall' : 'book-grid'}>
                  {grp.items.map((book) => {
                    const primaryR = book.renditions[0];
                    return (
                      <div key={book.id} className="book-card">
                        <div className="book-cover" onClick={() => onOpenBook(book)} title={book.title}>
                          <CoverThumb book={book} />
                          <div className="cover-corner">
                            <span
                              className={`badge ${
                                book.syncState === 'synced'
                                  ? 'badge-ready'
                                  : book.syncState === 'cloud-only'
                                    ? 'badge-pending'
                                    : 'badge-slate'
                              }`}
                            >
                              {book.syncState === 'synced' ? '✨' : book.syncState === 'cloud-only' ? '⏳' : '💾'}
                            </span>
                            {book.isFavorite && <span className="badge badge-pending">★</span>}
                          </div>
                          <div className="cover-progress-track">
                            <div
                              className="cover-progress-fill"
                              style={{ width: `${Math.min(100, Math.round(book.progress * 100))}%` }}
                            />
                          </div>
                        </div>

                        {viewMode === 'grid' && (
                          <div className="book-body">
                            <div className="book-title" onClick={() => onOpenBook(book)}>
                              {book.title}
                            </div>
                            <div className="book-author">{book.author || 'Unknown author'}</div>
                            <div className="pill-row">
                              {book.renditions.map((r) => (
                                <button
                                  key={r.fileName}
                                  className={`rendition-pill ${r.isLocal ? '' : 'remote'}`}
                                  title={r.isLocal ? `Open ${r.fileName}` : `Download ${r.fileName} from WebDAV`}
                                  onClick={() => (r.isLocal ? onOpenBook(book, r) : void onDownloadBook(r))}
                                >
                                  {r.ext}
                                  {r.isLocal ? '' : '↓'}
                                </button>
                              ))}
                              <span style={{ fontSize: 10, fontWeight: 700, marginLeft: 'auto' }}>
                                {Math.round(book.progress * 100)}%
                              </span>
                            </div>
                            {book.tags.length > 0 && (
                              <div className="pill-row">
                                {book.tags.slice(0, 3).map((t) => (
                                  <span key={t} className="badge badge-slate" style={{ fontSize: 9 }}>
                                    #{t}
                                  </span>
                                ))}
                              </div>
                            )}
                            <div className="book-actions">
                              {primaryR?.isLocal ? (
                                <button className="btn-xs btn-primary" onClick={() => onOpenBook(book)}>
                                  Read
                                </button>
                              ) : (
                                primaryR && (
                                  <button className="btn-xs btn-amber" onClick={() => void onDownloadBook(primaryR)}>
                                    ↓ Get
                                  </button>
                                )
                              )}
                              <button
                                className="btn-xs"
                                title="Toggle favorite"
                                onClick={() => void onToggleFavorite(book)}
                              >
                                {book.isFavorite ? '★' : '☆'}
                              </button>
                              <button className="btn-xs" title="Edit metadata & tags" onClick={() => onEditBook(book)}>
                                Edit
                              </button>
                              <button
                                className="btn-xs"
                                title="Mark read"
                                onClick={() =>
                                  void (book.progress >= 0.99 ? onResetProgress(book) : onMarkRead(book))
                                }
                              >
                                {book.progress >= 0.99 ? '↺' : '✓'}
                              </button>
                              {primaryR?.localPath && (
                                <button
                                  className="btn-xs"
                                  title="Reveal in Explorer"
                                  onClick={() => onRevealFile(primaryR.localPath!)}
                                >
                                  📂
                                </button>
                              )}
                              <button
                                className="btn-xs"
                                title={book.isExcluded ? 'Restore from excluded' : 'Exclude from library'}
                                onClick={() => void onToggleExcluded(book)}
                              >
                                🍙
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </>
  );
};
