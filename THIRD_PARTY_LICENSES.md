# Third-Party Licenses & FOSS Attributions

Librera Desktop builds upon and interoperates with the following open-source projects. Original `LICENSE` files and copyright notices are preserved verbatim.

| Project | License | Upstream Commit | How It Is Used |
| :--- | :--- | :--- | :--- |
| **[LibreraReader (`foobnix/LibreraReader`)](https://github.com/foobnix/LibreraReader)** | GPL-3.0 | `38ac016e01d284c7933826068ce8bb0e4b13e9ec` | Reference specification for Android wire-compatible flat-JSON sync (`profile.<name>/device.<ID>/app-*.json`), 3-way WebDAV sync semantics, `SharedBooks` progress merge (`CLOCK_TOLERANCE = 24h`), and library management UX. |
| **[Koodo Reader (`koodo-reader/koodo-reader`)](https://github.com/koodo-reader/koodo-reader)** | AGPL-3.0 | `182467ebdf297ecca5ebc1051bf61e3330421768` | Reference specification for `data.zip` backup archives (`book/`, `cover/`, `config/`) and Koodo `Book`/`Bookmark`/`Note` model interoperability inside the import bridge. (No Koodo source files or SQLite binaries are bundled.) |
| **[foliate-js (`johnfactotum/foliate-js`)](https://github.com/johnfactotum/foliate-js)** | MIT | `78914aef4466eb960965702401634c2cb348e9b1` | Vendored directly into `public/foliate/` (with `public/foliate/LICENSE` preserved) for reflowable EPUB, MOBI, AZW3, FB2, and CBZ rendering, CFI anchors, overlays, search, and pagination. |
| **[PDF.js (`mozilla/pdf.js`)](https://github.com/mozilla/pdf.js)** | Apache-2.0 | via `pdfjs-dist` npm | PDF canvas rendering, page navigation, zoom, and text/coordinate highlight overlay inside `ReaderView`. |
| **[fflate (`101arrowz/fflate`)](https://github.com/101arrowz/fflate)** | MIT | via `fflate` npm | Pure-JavaScript ZIP extraction for EPUB OPF metadata/cover scanning, CBZ archives, and Koodo `data.zip` import. |
| **[React & React DOM](https://react.dev/)** | MIT | via npm | Desktop renderer UI. |
| **[Electron](https://www.electronjs.org/)** | MIT | via npm | Windows desktop shell and `safeStorage` credential protection. |

All upstream `LICENSE` notices remain intact.
