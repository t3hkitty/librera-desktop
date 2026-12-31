# Upstream Sync Specification (Librera Android + FileJump Hardening + Koodo Bridge)

## Reference Commits Inspected
- `foobnix/LibreraReader`: `38ac016e01d284c7933826068ce8bb0e4b13e9ec`
- `koodo-reader/koodo-reader`: `182467ebdf297ecca5ebc1051bf61e3330421768`
- `johnfactotum/foliate-js`: `78914aef4466eb960965702401634c2cb348e9b1`

## 1. Librera Reader Android Wire Compatibility
Under `<davRoot>/<remoteFolder>/` (defaults to `Librera`, matching `WebDavSync.REMOTE_FOLDER`; configurable for FileJump e.g. `kittlib/Librera` or `kittlib`):

- `Books/` — Ebook binaries shared with Android.
- `profile.<profileName>/device.<DEVICE_ID>/` — One directory per device. Each device **writes only to its own directory** and **reads/merges across all `device.*` directories** (except deleting a bookmark/annotation removes matching entries across sibling device files, mirroring `BookmarksData.removeEverywhere`).
  - `app-Progress.json`: `{ "<filename>": { p, pt, cfi, t, z, sp, cp, dp, dc, lk, x, y, s, d, ln, pc, rtl } }`
  - `app-Bookmarks.json`: `{ "<timestampMs>": { path, text, pt, p, t, isF } }`
  - `app-Annotations.json`: `{ "<timestampMs>": { path, t, type, color, text, page, p, rects, cfi, pt } }`
  - `app-Favorite.json`, `app-Recent.json`, `app-Exclude.json`: `[{ name, path, time }]`
  - `app-Tags2.json`: `{ "<tag>": ["Books/<filename>", ...] }` (legacy `app-Tags.json` is also read automatically).

### Merge Invariants
- Cross-OS book matching uses **normalized basename** (`\` normalized to `/`, then basename), matching `ExtUtils.getFileName` so Android `internal-storage:/...`, `/storage/emulated/0/...`, and Windows `C:\...` match seamlessly.
- Synced paths written by Windows use `Books/<filename>` so Android Librera resolves them via `MyPath.getSyncPath`.
- Progress merge follows `SharedBooks.java`: newest `t` wins while ignoring records stamped more than `24h` (`86_400_000 ms`) ahead of the local clock (`CLOCK_TOLERANCE`).

## 2. FileJump (`davjump:kittlib`) Hardening
- **Zero blocking recursive `PROPFIND` scans on startup**: launches instantly from local `library-index.json`, `remote-catalog-cache.json`, and local `profile.*/device.*/*.json`.
- **Metadata-First default sync**: routine sync only runs `Depth: 1` on `profile.<name>/` and `profile.<name>/device.*/`.
- **Cancellable Chunked Catalog Indexing**: explicit user-triggered BFS scan with bounded concurrency (default `2`), inter-request pacing (`150 ms` default), and atomic checkpointing to `remote-catalog-cache.json` after each batch.
- **HTTP `409 Conflict` & Timeout Recovery**:
  - Per-collection `inflightMkcol` mutex prevents concurrent `MKCOL` races.
  - Segment-by-segment `ensureCollectionPath` treats `405` and verified `409` as resolved.
  - `PUT` returning `409` ensures parent folders exist, backs off with jitter, re-stats, and retries cleanly.
  - Idle-socket watchdog + per-request timeouts abort hung sockets and retry with exponential backoff + jitter on `408`, `409`, `429` (`Retry-After`), `500`/`502`/`503`/`504`, `ETIMEDOUT`, `ECONNRESET`, `ESOCKETTIMEDOUT`, `EPIPE`.
  - Immediate non-retryable stop on `401`, `403`, `507`.
- **Chunked / Resumable Downloads**: HTTP `Range: bytes=start-end` into `<dest>.part` (default `2 MiB` chunk), resuming cleanly on dropped connections and falling back gracefully to single-stream download on `200 OK`.
- **Atomic Temp-File Writes**: `.part` / `.tmp` + `.bak` snapshot + atomic `rename` on every disk write.
- **Conditional-PUT Fallback**: automatically detects servers rejecting `If-Match`/`If-None-Match` (`400`/`405`/`412`/`501`) and falls back safely.

## 3. Flat JSON + `.anymd` YAML Sidecars (Zero SQLite)
- Zero native C++ addons or SQLite dependencies.
- Optional `.anymd` YAML frontmatter sidecars preserve unknown keys strictly for interoperability with `t3hkitty/vaultr` and `t3hkitty/anymd`.
- **Pillar V Stem-Grouped Rendition Model**: same-stem files across formats (`book.epub`, `book.pdf`, `book.md`) are grouped into one library card with format pills and sweep immunity.

## 4. Koodo Reader Bridge
- Imports Koodo `data.zip` backups (`book/`, `cover/`, `config/*.json`) or Koodo WebDAV directories directly into Librera `Books/` and `app-Progress.json` / `app-Bookmarks.json` / `app-Annotations.json`.
- FBReader is intentionally excluded.
