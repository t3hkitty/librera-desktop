import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { BookRecord, BookRendition, LibreraAnnotation, ReaderSettings } from '../../shared/types';

// Point PDF.js worker to the bundled static file for Electron `file://` compatibility.
pdfjsLib.GlobalWorkerOptions.workerSrc = './pdfjs/pdf.worker.min.mjs';

interface Props {
  book: BookRecord;
  rendition: BookRendition;
  settings: ReaderSettings;
  initialLocation?: { p?: number; cfi?: string; page?: number };
  onUpdateSettings: (patch: Partial<ReaderSettings>) => Promise<void>;
  onClose: () => Promise<void>;
  onToast: (msg: string) => void;
}

interface TocItem {
  label: string;
  href: string;
}

const THEME_PALETTE: Record<ReaderSettings['theme'], { bg: string; fg: string; label: string }> = {
  paper: { bg: '#FFFDF7', fg: '#1A1A1A', label: 'Paper' },
  sepia: { bg: '#F4ECD8', fg: '#3B2F2F', label: 'Sepia' },
  amber: { bg: '#FFFBEB', fg: '#1E1E2E', label: 'Amber' },
  indigo: { bg: '#2E1A47', fg: '#FFFBEB', label: 'Indigo' },
  slate: { bg: '#1E1E2E', fg: '#E6E6FA', label: 'Slate' },
};

interface FoliateViewElement extends HTMLElement {
  open(file: File | Blob): Promise<void>;
  init(opts: { lastLocation?: string; showTextStart?: boolean }): Promise<void>;
  goTo(target: string | number): Promise<void>;
  goToFraction(fraction: number): Promise<void>;
  prev(): Promise<void>;
  next(): Promise<void>;
  addAnnotation(ann: { value: string; color?: string; type?: string }): void;
  deleteAnnotation(ann: { value: string }): void;
  search(opts: { query: string }): AsyncIterable<unknown>;
  book?: { toc?: Array<{ label: string; href: string }> };
  renderer?: {
    setStyles?(css: string): void;
    setAttribute(name: string, value: string): void;
  };
  close?(): void;
}

export const ReaderView: React.FC<Props> = ({
  book,
  rendition,
  settings,
  initialLocation,
  onUpdateSettings,
  onClose,
  onToast,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const foliateRef = useRef<FoliateViewElement | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const textScrollRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const currentCfiRef = useRef<string>(initialLocation?.cfi ?? book.progressCfi ?? '');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showSidebar, setShowSidebar] = useState(false);
  const [toc, setToc] = useState<TocItem[]>([]);
  const [progress, setProgress] = useState(initialLocation?.p ?? book.progress ?? 0);
  const [currentCfi, setCurrentCfi] = useState(initialLocation?.cfi ?? book.progressCfi ?? '');
  const [currentSnippet, setCurrentSnippet] = useState(book.progressPt ?? '');
  const [pdfPage, setPdfPage] = useState(initialLocation?.page && initialLocation.page > 0 ? initialLocation.page : 1);
  const [pdfNumPages, setPdfNumPages] = useState(0);
  const [pdfZoom, setPdfZoom] = useState(1.25);
  const [plainText, setPlainText] = useState('');
  const [annotations, setAnnotations] = useState<LibreraAnnotation[]>([]);
  const [selectionNote, setSelectionNote] = useState<{ text: string; cfi: string; color: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchStatus, setSearchStatus] = useState('');

  const isPdf = rendition.ext === 'pdf';
  const isText = rendition.ext === 'txt' || rendition.ext === 'md';
  const palette = THEME_PALETTE[settings.theme];

  const scheduleProgressSave = (p: number, cfi: string, pt: string) => {
    setProgress(p);
    setCurrentCfi(cfi);
    currentCfiRef.current = cfi;
    if (pt) setCurrentSnippet(pt);
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void window.libreraApi.saveProgress(rendition.fileName, {
        p: Math.max(0, Math.min(1, p)),
        cfi,
        pt: pt.slice(0, 120),
        t: Date.now(),
      });
    }, 350);
  };

  const applyFoliateStyles = (view: FoliateViewElement, s: ReaderSettings) => {
    const pal = THEME_PALETTE[s.theme];
    const css = `
      html, body {
        background: ${pal.bg} !important;
        color: ${pal.fg} !important;
        font-size: ${s.fontSize}px !important;
        line-height: ${s.lineHeight} !important;
        padding: 0 ${s.margin}px !important;
      }
      a { color: ${s.theme === 'indigo' || s.theme === 'slate' ? '#fde68a' : '#2e1a47'} !important; }
    `;
    view.renderer?.setStyles?.(css);
    view.renderer?.setAttribute('flow', s.flow);
    view.renderer?.setAttribute('max-column-count', String(s.columns));
  };

  useEffect(() => {
    if (foliateRef.current) {
      applyFoliateStyles(foliateRef.current, settings);
    }
  }, [settings]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    const run = async () => {
      try {
        if (!rendition.localPath) {
          throw new Error('This rendition is cloud-only. Download it first before reading.');
        }
        const [bytes, savedProg, bookAnns] = await Promise.all([
          window.libreraApi.readBookBytes(rendition.localPath),
          window.libreraApi.getProgress(rendition.fileName),
          window.libreraApi.listAnnotations(rendition.fileName),
        ]);
        if (cancelled) return;
        setAnnotations(bookAnns);

        const startFraction = initialLocation?.p ?? savedProg?.p ?? 0;
        const startCfi = initialLocation?.cfi || savedProg?.cfi || '';
        setProgress(startFraction);
        setCurrentCfi(startCfi);

        if (isPdf) {
          const loadingTask = pdfjsLib.getDocument({ data: bytes.slice() });
          const doc = await loadingTask.promise;
          if (cancelled) {
            await doc.destroy();
            return;
          }
          pdfDocRef.current = doc;
          setPdfNumPages(doc.numPages);
          const targetPage =
            initialLocation?.page && initialLocation.page > 0
              ? Math.min(doc.numPages, initialLocation.page)
              : startFraction > 0
                ? Math.max(1, Math.min(doc.numPages, Math.round(startFraction * doc.numPages)))
                : 1;
          setPdfPage(targetPage);
          setLoading(false);
          return;
        }

        if (isText) {
          const text = new TextDecoder('utf-8').decode(bytes);
          setPlainText(text);
          setLoading(false);
          window.setTimeout(() => {
            const el = textScrollRef.current;
            if (el && startFraction > 0) {
              el.scrollTop = startFraction * Math.max(0, el.scrollHeight - el.clientHeight);
            }
          }, 50);
          return;
        }

        // Reflowable / Comic formats via vendored static foliate-js (`./foliate/view.js`)
        const foliateModuleUrl = './foliate/view.js';
        await import(/* @vite-ignore */ foliateModuleUrl);
        if (cancelled || !hostRef.current) return;

        hostRef.current.innerHTML = '';
        const view = document.createElement('foliate-view') as FoliateViewElement;
        view.style.display = 'block';
        view.style.width = '100%';
        view.style.height = '100%';
        hostRef.current.appendChild(view);
        foliateRef.current = view;

        view.addEventListener('relocate', (ev: Event) => {
          const detail = (ev as CustomEvent).detail as { fraction?: number; cfi?: string; tocItem?: { label?: string } };
          const frac = typeof detail.fraction === 'number' ? detail.fraction : 0;
          const cfi = detail.cfi ?? '';
          const pt = detail.tocItem?.label ?? '';
          scheduleProgressSave(frac, cfi, pt);
        });

        view.addEventListener('create-overlay', (ev: Event) => {
          const detail = (ev as CustomEvent).detail as { index?: number };
          for (const ann of bookAnns) {
            if (ann.cfi) {
              try {
                view.addAnnotation({ value: ann.cfi, color: ann.color || '#fde047' });
              } catch {
                // Skip invalid CFI gracefully
              }
            }
          }
          void detail;
        });

        view.addEventListener('load', (ev: Event) => {
          const doc = (ev as CustomEvent).detail?.doc as Document | undefined;
          if (!doc) return;
          doc.addEventListener('mouseup', () => {
            const sel = doc.getSelection();
            const txt = sel?.toString().trim() ?? '';
            if (txt.length > 0 && sel && sel.rangeCount > 0) {
              setSelectionNote({ text: txt.slice(0, 600), cfi: currentCfiRef.current, color: '#FEF08A' });
            }
          });
        });

        const file = new File([new Uint8Array(bytes)], rendition.fileName);
        await view.open(file);
        if (cancelled) return;

        const bookToc = view.book?.toc ?? [];
        setToc(bookToc.map((t) => ({ label: t.label, href: t.href })));

        applyFoliateStyles(view, settings);
        if (startCfi) {
          try {
            await view.init({ lastLocation: startCfi });
          } catch {
            await view.init({ showTextStart: true });
            if (startFraction > 0) await view.goToFraction(startFraction);
          }
        } else {
          await view.init({ showTextStart: true });
          if (startFraction > 0) await view.goToFraction(startFraction);
        }

        for (const ann of bookAnns) {
          if (ann.cfi) {
            try {
              view.addAnnotation({ value: ann.cfi, color: ann.color || '#FEF08A' });
            } catch {
              // Ignore non-matching CFIs
            }
          }
        }
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      foliateRef.current?.close?.();
      foliateRef.current = null;
      if (pdfDocRef.current) {
        void pdfDocRef.current.destroy();
        pdfDocRef.current = null;
      }
    };
  }, [rendition.localPath, rendition.fileName]);

  // Render active PDF page onto canvas
  useEffect(() => {
    if (!isPdf || !pdfDocRef.current || !pdfCanvasRef.current || loading) return;
    let active = true;
    const renderPage = async () => {
      const page = await pdfDocRef.current!.getPage(pdfPage);
      if (!active || !pdfCanvasRef.current) return;
      const viewport = page.getViewport({ scale: pdfZoom });
      const canvas = pdfCanvasRef.current;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      const frac = pdfDocRef.current!.numPages > 0 ? pdfPage / pdfDocRef.current!.numPages : 0;
      scheduleProgressSave(frac, '', `Page ${pdfPage} / ${pdfDocRef.current!.numPages}`);
    };
    void renderPage();
    return () => {
      active = false;
    };
  }, [isPdf, pdfPage, pdfZoom, loading]);

  // Keyboard navigation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        if (isPdf) setPdfPage((p) => Math.min(pdfNumPages || p, p + 1));
        else void foliateRef.current?.next();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        if (isPdf) setPdfPage((p) => Math.max(1, p - 1));
        else void foliateRef.current?.prev();
      } else if (e.key === 'Escape') {
        void onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isPdf, pdfNumPages, onClose]);

  const handleAddBookmark = async () => {
    const snippet = currentSnippet || (isPdf ? `Page ${pdfPage} of ${pdfNumPages}` : `${book.title} @ ${Math.round(progress * 100)}%`);
    await window.libreraApi.addBookmark({
      bookPathOrName: rendition.fileName,
      text: snippet,
      p: progress,
      pt: snippet,
    });
    onToast(`🌸 Saved bookmark at ${Math.round(progress * 100)}%`);
  };

  const handleSaveSelectionHighlight = async (type: 0 | 1 | 2) => {
    if (!selectionNote) return;
    const saved = await window.libreraApi.addAnnotation({
      bookPathOrName: rendition.fileName,
      type,
      color: selectionNote.color,
      text: selectionNote.text,
      page: isPdf ? pdfPage - 1 : 0,
      p: progress,
      cfi: selectionNote.cfi,
      pt: currentSnippet,
    });
    setAnnotations((prev) => [saved, ...prev]);
    if (saved.cfi && foliateRef.current) {
      try {
        foliateRef.current.addAnnotation({ value: saved.cfi, color: saved.color });
      } catch {
        // Ignore
      }
    }
    setSelectionNote(null);
    onToast('✨ Saved highlight to app-Annotations.json');
  };

  const handleSearch = async () => {
    const q = searchQuery.trim();
    if (!q || !foliateRef.current?.search) return;
    setSearchStatus('Searching...');
    try {
      let count = 0;
      for await (const res of foliateRef.current.search({ query: q })) {
        if (res && typeof res === 'object' && 'cfi' in res) {
          count += 1;
          if (count === 1) {
            await foliateRef.current.goTo(String((res as { cfi: string }).cfi));
          }
          if (count >= 25) break;
        }
      }
      setSearchStatus(count > 0 ? `Found ${count}+ matches` : 'No matches');
    } catch {
      setSearchStatus('Search unavailable for this format');
    }
  };

  const handleClose = async () => {
    // Flush current progress immediately before closing
    await window.libreraApi.saveProgress(rendition.fileName, {
      p: Math.max(0, Math.min(1, progress)),
      cfi: currentCfi,
      pt: currentSnippet.slice(0, 120),
      t: Date.now(),
    });
    await onClose();
  };

  return (
    <div className="reader-overlay" style={{ background: palette.bg, color: palette.fg }}>
      <div className="reader-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <button className="btn-xs btn-danger" onClick={() => void handleClose()}>
            ← Close & Sync
          </button>
          <button className="btn-xs btn-amber" onClick={() => setShowSidebar((v) => !v)}>
            ☰ TOC & Marks
          </button>
          <strong style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 260 }}>
            {book.title} ({rendition.ext.toUpperCase()})
          </strong>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <select
            value={settings.theme}
            onChange={(e) => void onUpdateSettings({ theme: e.target.value as ReaderSettings['theme'] })}
            style={{ padding: '2px 4px', fontSize: 11 }}
          >
            {Object.entries(THEME_PALETTE).map(([k, v]) => (
              <option key={k} value={k}>
                Theme: {v.label}
              </option>
            ))}
          </select>

          {isPdf ? (
            <>
              <button className="btn-xs" onClick={() => setPdfZoom((z) => Math.max(0.5, z - 0.15))}>
                −
              </button>
              <span style={{ fontSize: 11 }}>{Math.round(pdfZoom * 100)}%</span>
              <button className="btn-xs" onClick={() => setPdfZoom((z) => Math.min(3, z + 0.15))}>
                +
              </button>
              <button
                className="btn-xs"
                onClick={() => void onUpdateSettings({ pdfInvertNight: !settings.pdfInvertNight })}
              >
                {settings.pdfInvertNight ? '☀ Normal' : '☾ Invert'}
              </button>
            </>
          ) : (
            <>
              <button
                className="btn-xs"
                onClick={() => void onUpdateSettings({ fontSize: Math.max(12, settings.fontSize - 2) })}
              >
                A-
              </button>
              <span style={{ fontSize: 11 }}>{settings.fontSize}px</span>
              <button
                className="btn-xs"
                onClick={() => void onUpdateSettings({ fontSize: Math.min(34, settings.fontSize + 2) })}
              >
                A+
              </button>
              <button
                className="btn-xs"
                onClick={() =>
                  void onUpdateSettings({ flow: settings.flow === 'paginated' ? 'scrolled' : 'paginated' })
                }
              >
                {settings.flow === 'paginated' ? 'Paged' : 'Scroll'}
              </button>
              <button
                className="btn-xs"
                onClick={() => void onUpdateSettings({ columns: settings.columns === 1 ? 2 : 1 })}
              >
                {settings.columns} Col
              </button>
            </>
          )}

          <button className="btn-xs btn-mint" onClick={() => void handleAddBookmark()}>
            🌸 + Bookmark
          </button>
        </div>
      </div>

      <div className={`reader-stage ${showSidebar ? 'with-sidebar' : ''}`}>
        {showSidebar && (
          <div className="reader-sidebar">
            {!isPdf && !isText && (
              <div style={{ marginBottom: 8 }}>
                <div style={{ display: 'flex', gap: 3 }}>
                  <input
                    style={{ flex: 1, fontSize: 11, padding: '2px 4px' }}
                    placeholder="Search in book..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void handleSearch()}
                  />
                  <button className="btn-xs btn-amber" onClick={() => void handleSearch()}>
                    Go
                  </button>
                </div>
                {searchStatus && <div style={{ fontSize: 10, marginTop: 2 }}>{searchStatus}</div>}
              </div>
            )}

            <div style={{ fontWeight: 900, fontSize: 11, marginBottom: 4 }}>📑 Table of Contents</div>
            {toc.length === 0 ? (
              <div style={{ fontSize: 11, opacity: 0.7, marginBottom: 10 }}>No embedded TOC</div>
            ) : (
              toc.map((item, idx) => (
                <button
                  key={`${item.href}-${idx}`}
                  className="nav-item"
                  style={{ fontSize: 11, marginBottom: 2, padding: '3px 6px' }}
                  onClick={() => void foliateRef.current?.goTo(item.href)}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
                </button>
              ))
            )}

            <div className="sidebar-divider" />
            <div style={{ fontWeight: 900, fontSize: 11, marginBottom: 4 }}>
              ✨ Highlights ({annotations.length})
            </div>
            {annotations.map((ann) => (
              <div
                key={ann.t}
                style={{
                  border: '1px solid #000',
                  background: '#27273a',
                  padding: 4,
                  marginBottom: 4,
                  fontSize: 11,
                }}
              >
                <div>{ann.text}</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
                  <span>{Math.round(ann.p * 100)}%</span>
                  {ann.cfi && (
                    <button className="btn-xs" onClick={() => void foliateRef.current?.goTo(ann.cfi)}>
                      Go
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="reader-canvas-host" style={{ background: palette.bg, color: palette.fg }}>
          {loading && (
            <div style={{ padding: 24, fontWeight: 800 }}>🐾 Opening {rendition.fileName}...</div>
          )}
          {error && (
            <div className="panel" style={{ margin: 16, background: '#fecaca' }}>
              <strong>Could not open book:</strong> {error}
            </div>
          )}

          {selectionNote && (
            <div
              className="panel panel-amber"
              style={{
                position: 'fixed',
                top: 48,
                right: 16,
                zIndex: 130,
                width: 300,
              }}
            >
              <div style={{ fontWeight: 800, fontSize: 11, marginBottom: 4 }}>✨ Mark selection:</div>
              <div style={{ fontSize: 11, marginBottom: 6, maxHeight: 60, overflow: 'auto' }}>
                &ldquo;{selectionNote.text}&rdquo;
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <button className="btn-xs btn-amber" onClick={() => void handleSaveSelectionHighlight(0)}>
                  Highlight
                </button>
                <button className="btn-xs" onClick={() => void handleSaveSelectionHighlight(1)}>
                  Underline
                </button>
                <button className="btn-xs" onClick={() => void handleSaveSelectionHighlight(2)}>
                  Strike
                </button>
                <button className="btn-xs btn-danger" onClick={() => setSelectionNote(null)}>
                  ×
                </button>
              </div>
            </div>
          )}

          {!isPdf && !isText && <div ref={hostRef} style={{ width: '100%', height: '100%' }} />}

          {isPdf && !loading && !error && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'center',
                padding: 16,
                filter: settings.pdfInvertNight ? 'invert(0.9) hue-rotate(180deg)' : undefined,
              }}
            >
              <canvas ref={pdfCanvasRef} style={{ border: '2px solid #000', boxShadow: '4px 4px 0px #000' }} />
            </div>
          )}

          {isText && !loading && !error && (
            <div
              ref={textScrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                const denom = Math.max(1, el.scrollHeight - el.clientHeight);
                scheduleProgressSave(el.scrollTop / denom, '', '');
              }}
              onMouseUp={() => {
                const txt = window.getSelection()?.toString().trim() ?? '';
                if (txt.length > 0) setSelectionNote({ text: txt.slice(0, 600), cfi: '', color: '#FEF08A' });
              }}
              style={{
                height: '100%',
                overflowY: 'auto',
                padding: `${settings.margin}px`,
                maxWidth: 820,
                margin: '0 auto',
                fontSize: settings.fontSize,
                lineHeight: settings.lineHeight,
                whiteSpace: 'pre-wrap',
                fontFamily: rendition.ext === 'md' ? 'var(--font-ui)' : 'var(--font-mono)',
              }}
            >
              {plainText}
            </div>
          )}
        </div>
      </div>

      <div className="reader-footer">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            className="btn-xs"
            onClick={() => (isPdf ? setPdfPage((p) => Math.max(1, p - 1)) : void foliateRef.current?.prev())}
          >
            ◀ Prev
          </button>
          <button
            className="btn-xs"
            onClick={() => (isPdf ? setPdfPage((p) => Math.min(pdfNumPages || p, p + 1)) : void foliateRef.current?.next())}
          >
            Next ▶
          </button>
          <span>
            {isPdf ? `Page ${pdfPage}/${pdfNumPages}` : currentSnippet || 'Ready'}
          </span>
        </div>
        <span>
          Progress: <strong>{Math.round(progress * 100)}%</strong> {currentCfi ? '· CFI synced' : ''}
        </span>
      </div>
    </div>
  );
};
