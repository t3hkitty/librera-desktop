import React, { useState } from 'react';
import type { BookMetadataOverride, BookRecord, BookRendition } from '../../shared/types';

interface Props {
  book: BookRecord;
  allTags: string[];
  onClose: () => void;
  onSaveMetadata: (assetStem: string, patch: BookMetadataOverride) => Promise<void>;
  onSetTags: (fileName: string, tags: string[]) => Promise<void>;
  onCreateTag: (tag: string) => Promise<void>;
  onOpenRendition: (book: BookRecord, rendition: BookRendition) => void;
  onDownloadRendition: (rendition: BookRendition) => Promise<void>;
  onUploadRendition: (rendition: BookRendition) => Promise<void>;
  onExportSidecar: (book: BookRecord) => Promise<void>;
  onRevealFile: (localPath: string) => void;
}

export const BookDetailModal: React.FC<Props> = ({
  book,
  allTags,
  onClose,
  onSaveMetadata,
  onSetTags,
  onCreateTag,
  onOpenRendition,
  onDownloadRendition,
  onUploadRendition,
  onExportSidecar,
  onRevealFile,
}) => {
  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author);
  const [series, setSeries] = useState(book.series);
  const [seriesIndex, setSeriesIndex] = useState(book.seriesIndex !== null ? String(book.seriesIndex) : '');
  const [genre, setGenre] = useState(book.genre);
  const [language, setLanguage] = useState(book.language);
  const [publisher, setPublisher] = useState(book.publisher);
  const [publishedYear, setPublishedYear] = useState(book.publishedYear);
  const [isbn, setIsbn] = useState(book.isbn);
  const [description, setDescription] = useState(book.description);
  const [selectedTags, setSelectedTags] = useState<string[]>(book.tags);
  const [newTag, setNewTag] = useState('');
  const [saving, setSaving] = useState(false);

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  };

  const handleAddTag = async () => {
    const clean = newTag.trim();
    if (!clean) return;
    await onCreateTag(clean);
    if (!selectedTags.includes(clean)) {
      setSelectedTags((prev) => [...prev, clean]);
    }
    setNewTag('');
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const idxNum = seriesIndex.trim() ? Number.parseFloat(seriesIndex) : null;
      await onSaveMetadata(book.assetStem, {
        title: title.trim() || book.primaryFileName,
        author: author.trim(),
        series: series.trim(),
        seriesIndex: Number.isFinite(idxNum as number) ? idxNum : null,
        genre: genre.trim(),
        language: language.trim(),
        publisher: publisher.trim(),
        publishedYear: publishedYear.trim(),
        isbn: isbn.trim(),
        description: description.trim(),
      });
      await onSetTags(book.primaryFileName, selectedTags);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const mergedTags = Array.from(new Set([...allTags, ...selectedTags])).sort((a, b) => a.localeCompare(b));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <div className="panel-title">
          <span>💜 Edit Book & Renditions — {book.primaryFileName}</span>
          <button className="btn-xs btn-danger" onClick={onClose}>
            ✕ Close
          </button>
        </div>

        <div className="panel" style={{ marginBottom: 6 }}>
          <div style={{ fontWeight: 800, fontSize: 11, marginBottom: 4 }}>
            ✨ Format Renditions (Stem: <code>{book.assetStem}</code> — Pillar V Sweep Immune)
          </div>
          {book.renditions.map((r) => (
            <div
              key={`${r.ext}-${r.fileName}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                border: '1px solid #000',
                padding: '3px 6px',
                marginBottom: 4,
                background: '#f5f5ff',
              }}
            >
              <div style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                <span className="badge badge-indigo" style={{ marginRight: 4 }}>
                  {r.ext.toUpperCase()}
                </span>
                <strong>{r.fileName}</strong>{' '}
                <span style={{ fontSize: 10, color: '#444' }}>
                  ({(r.size / 1024).toFixed(1)} KB · {r.isLocal && r.isRemote ? '✨ synced' : r.isLocal ? '💾 local' : '⏳ cloud-only'})
                </span>
              </div>
              <div style={{ display: 'flex', gap: 3 }}>
                {r.isLocal ? (
                  <>
                    <button className="btn-xs btn-primary" onClick={() => onOpenRendition(book, r)}>
                      📖 Open
                    </button>
                    <button className="btn-xs" onClick={() => onUploadRendition(r)}>
                      ↑ Upload
                    </button>
                    {r.localPath && (
                      <button className="btn-xs" onClick={() => onRevealFile(r.localPath!)}>
                        📂 Reveal
                      </button>
                    )}
                  </>
                ) : (
                  <button className="btn-xs btn-amber" onClick={() => onDownloadRendition(r)}>
                    ↓ Download
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="form-grid">
          <div className="form-field full">
            <label>Title</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Author</label>
            <input value={author} onChange={(e) => setAuthor(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Genre</label>
            <input value={genre} onChange={(e) => setGenre(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Series</label>
            <input value={series} onChange={(e) => setSeries(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Series Index</label>
            <input value={seriesIndex} onChange={(e) => setSeriesIndex(e.target.value)} placeholder="e.g. 1" />
          </div>
          <div className="form-field">
            <label>Language</label>
            <input value={language} onChange={(e) => setLanguage(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Publisher</label>
            <input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Year</label>
            <input value={publishedYear} onChange={(e) => setPublishedYear(e.target.value)} />
          </div>
          <div className="form-field">
            <label>ISBN</label>
            <input value={isbn} onChange={(e) => setIsbn(e.target.value)} />
          </div>
          <div className="form-field full">
            <label>Description</label>
            <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </div>

        <div className="panel" style={{ marginTop: 8, marginBottom: 6 }}>
          <div style={{ fontWeight: 800, fontSize: 11, marginBottom: 4 }}>
            🐾 Librera Tags (<code>app-Tags2.json</code> — synced to Android)
          </div>
          <div className="pill-row" style={{ marginBottom: 6 }}>
            {mergedTags.length === 0 && <span style={{ fontSize: 11, color: '#555' }}>No tags created yet.</span>}
            {mergedTags.map((tag) => (
              <button
                key={tag}
                className={`chip ${selectedTags.includes(tag) ? 'active' : ''}`}
                onClick={() => toggleTag(tag)}
              >
                {selectedTags.includes(tag) ? '✓ ' : ''}#{tag}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <input
              style={{ flex: 1 }}
              value={newTag}
              placeholder="New tag name..."
              onChange={(e) => setNewTag(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void handleAddTag()}
            />
            <button onClick={() => void handleAddTag()}>+ Add Tag</button>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, marginTop: 8 }}>
          <button className="btn-mint" onClick={() => void onExportSidecar(book)}>
            🌸 Export .anymd Sidecar
          </button>
          <div style={{ display: 'flex', gap: 6 }}>
            <button onClick={onClose}>Cancel</button>
            <button className="btn-primary" disabled={saving} onClick={() => void handleSave()}>
              {saving ? '🐾 Saving...' : '✨ Save Changes'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
