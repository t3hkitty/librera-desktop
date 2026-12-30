# Librera Desktop (Windows)

A clean, crash-proof Windows desktop ebook manager and reader built on Electron + React + `foliate-js` + PDF.js that **syncs directly with Librera Reader on Android over WebDAV** (zero SQLite, zero native C++ addons) and is hardened specifically for **FileJump (`davjump:kittlib`)** WebDAV.

---

## Highlights

- **Exact Android Librera Reader Compatibility**: Syncs flat JSON files under `profile.<name>/device.<ID>/` (`app-Progress.json`, `app-Bookmarks.json`, `app-Annotations.json`, `app-Favorite.json`, `app-Recent.json`, `app-Exclude.json`, `app-Tags2.json` + legacy `app-Tags.json`) and books under `Books/`. Writes **only** to its own `device.Windows_<host>` directory and merges sibling Android devices using `SharedBooks`'s exact 24-hour `CLOCK_TOLERANCE` rule.
- **FileJump (`davjump:kittlib`) Hardened WebDAV Engine** (`src/sync/webdavClient.ts`, `src/sync/webdavSync.ts`):
  - **Zero blocking recursive `PROPFIND` scans on startup** — launches instantly from local caches.
  - **Metadata-First default sync** — syncs only `profile.<name>/device.<ID>/` via targeted `Depth: 1` requests without crawling `Books/`.
  - **Cancellable, checkpointed chunked catalog scanner** — bounded concurrency + pacing + atomic `remote-catalog-cache.json` checkpoints so timeouts resume where they stopped.
  - **Graceful HTTP `409 Conflict` & timeout recovery** — `inflightMkcol` deduplication mutex, segment-by-segment `ensureCollectionPath`, `PUT` 409 backoff/retry, conditional-PUT fallback (`400`/`405`/`501`), exponential backoff + jitter on `408`/`409`/`429`/`500`/`502`/`503`/`504`, and idle-socket watchdog.
  - **Chunked resumable downloads** — HTTP `Range: bytes=start-end` into `<dest>.part` (default 2 MiB chunks) with SHA-256 verification and atomic rename; seamless fallback on `200 OK`.
  - **6-Step Diagnostics Probe** — verifies TLS, auth, XML namespace parsing, `MKCOL`/409 behavior, `Range` support, and ETag round-trip without touching your library files.
- **Flat JSON + `.anymd` YAML Sidecars**: Zero SQLite or RDBMS overhead. Exports `.anymd` sidecars preserving unknown YAML keys and user notes.
- **Pillar V Stem-Grouped Renditions**: Groups `book.epub`, `book_print.pdf`, and `book.md` into a single card with clickable format pills and sweep immunity.
- **Built-in Multi-Format Reader**: Vendored MIT `foliate-js` (EPUB, MOBI, AZW3, FB2, CBZ) + `pdfjs-dist` (PDF with night invert) + TXT/MD, syncing exact `cfi` / `p` / `pt` / `t`.
- **Koodo Reader Bridge**: Import Koodo `data.zip` backups or pull from a Koodo WebDAV folder into Librera format. (FBReader is intentionally excluded.)

---

## Development & Packaging

```bash
npm install
npm run typecheck
npm test
npm run build

# Build Windows portable zip on Linux/macOS (without Wine)
npm run dist:win:zip

# Build full Windows NSIS installer + portable exe + zip (on Windows or GitHub Actions)
npm run dist:win
```

Windows `.exe` installers and portable `.zip` packages are automatically built on `windows-latest` via `.github/workflows/build-windows.yml`.

## Architecture & Licenses

See [`UPSTREAM_SYNC_SPEC.md`](UPSTREAM_SYNC_SPEC.md) and [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md). Licensed under **GPL-3.0-or-later** (`LICENSE`).
