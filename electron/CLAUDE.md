[根目录](../CLAUDE.md) > **electron/**

# electron/ — Main Process and Preload

## Responsibilities

`electron/` owns OS and privileged capabilities:

- application lifecycle, single-instance behavior, and BrowserWindow creation;
- typed IPC registration and preload wrappers;
- SQLite and managed document files (PDF, DOCX, Markdown);
- native document selection, validation, import, and exact-hash repair;
- `papermind-document://` source and resource delivery;
- DOCX package preflight before any row or managed file exists;
- official Docling HTTPS networking and cache identity;
- isolated live web preview and transient rendered-source capture;
- PDF material parsing plus live-web summary preparation.

Selected types and pure validators come from `src/types/` and `src/utils/`.
Those imports are a current shared-code boundary, not renderer execution.

## Startup

`electron/main.ts` performs:

1. `papermind-document` privileged protocol declaration and product identity setup;
2. single-instance lock;
3. after `app.whenReady()`: `initDb()`;
4. register the `papermind-document` handler over the document repository;
5. `registerIpc()`;
6. create the main window and register its preview controller.

The window uses `sandbox: true`, `contextIsolation: true`,
`nodeIntegration: false`, and `webSecurity: true`. New-window and navigation
requests are denied in-app; valid HTTP(S) targets are handed to the system
browser.

## IPC Surface

`electron/preload.ts` exposes:

- `window.db`: `document`, `documentSummary`, `webQa`, `webSummary`, `docling`,
  `abstractCheckpoint`, `paperAbstract`, `kb`, `chat`, `highlight`,
  `settings`, `data`, `index`, and `tree`;
- `window.preview`: live preview control, transient source reads, summary preparation, and state subscription.

All invoke channels are registered in `electron/ipc.ts`. Preview channels are
registered there too, then delegated to controllers from `webPreview.ts`.

`ipcSecurity.ts` only validates that a call came from the registered
application main frame at the expected URL. Runtime argument validation is
distributed across handlers, `backupValidation.ts`, repositories, URL/service
validators, and preview controllers.

When changing a channel, synchronize `src/types/ipcContract.ts`,
`electron/ipc.ts`, `electron/preload.ts`, global declarations, and test mocks.

`document:*` handlers return fixed, path-free error messages; native and SQL
error text never crosses that boundary.

## PDF-Only Capability Gate

Indexing, trees, highlights, Docling parsing, paper summaries, checkpoints,
`document:readPdfSource`, and conversation document lists accept only PDF
documents. `requirePdfDocument(id, feature)` in `db/index.ts` is the single
gate; each handler calls it (directly or through the database API) before
reading source bytes or writing a row. Writes also reject unknown IDs; reads
of a deleted document keep their ordinary empty result. The document-summary
namespace accepts only `paper`; live-web summaries use `webSummary` and the
preview preparation path.

## Main-Process Modules

| Module | Responsibility |
|---|---|
| `main.ts` | Lifecycle, window, single-instance lock, document protocol registration |
| `ipc.ts` | Typed channel registration and trusted-frame gate |
| `preload.ts` | Context-bridge wrappers |
| `ipcSecurity.ts` | Application-frame identity check |
| `documentProtocol.ts` | `papermind-document` URL parsing, ownership checks, fixed MIME, range responses |
| `documentImport.ts` | Native picker import, staged-byte validation, exact-hash repair, external open |
| `documentFiles.ts` | Managed path derivation and recoverable file/SQL transactions |
| `markdownDocument.ts` | Markdown source acquisition and contained local-image collection |
| `docxPreflight.ts` | ZIP central-directory and XML safety inspection for DOCX |
| `docling.ts` | PDF parse/cache orchestration and official-config identity |
| `doclingClient.ts` | Official Docling HTTPS requests and summary conversion |
| `summaryParsing.ts` | PDF material parsing and cache identity |
| `htmlSummary.ts` | Parse a transient rendered `LiveWebSource` into `ParsedDocument` |
| `webPreview.ts` | Isolated live-only preview controller |
| `webSummaryCapture.ts` | Transient live-session image acquisition and summary preparation |
| `db/` | SQLite, repositories, document migration, backup, and file recovery |

`config/docling-service.json` is authoritative for the endpoint, 60-second
deadline, and OCR/formula/table presets. Only the API key comes from SQLite
settings. There is no tunnel, local probe, caller-supplied URL, or fallback.
The current example domain is intentionally unavailable until deployment.

## Summary Boundary

`documentSummary:parse` reads only a managed PDF and calls
`convertPdfForSummary`. Its result and images are stored in
`document_summary_records` / `document_summary_assets`. A web summary freezes
the currently rendered DOM as an in-memory `LiveWebSource`, acquires candidate
images through that page's Chromium session, sends the material to the model,
then stores only the historical summary and image bytes referenced by its
completed Markdown.

`document_parses` / `document_assets` and `abstract_checkpoints` are legacy
surfaces. Do not describe them as the active parsed-summary storage path.

## Security Notes

- The official service configuration must pass the strict public HTTPS parser.
- Redirects are disabled for provider and Docling requests.
- The renderer never receives a filesystem path. Sources are read through
  `papermind-document://<id>/source` and `/resources/<resourceId>`, which serve
  only files registered to that document, refuse symlinks and path escapes,
  and send a fixed MIME type with `nosniff`.
- Import and repair read bytes only from the native picker; the renderer
  cannot supply bytes or paths.
- DOCX packages are rejected before import for traversal names, external
  relationships other than hyperlinks and attached-template paths, altChunks,
  DTD/entity declarations in any part the renderer parses as markup,
  encryption, overlapping entries, or any exceeded budget. Budgets are
  constants in `docxPreflight.ts`; callers may tighten but never widen them.
- Markdown images must be regular PNG/JPEG/WebP/GIF files inside the source
  file's real directory; absolute paths, parent traversal, and symlinks are
  skipped with a path-free warning.
- API keys are locally stored settings; default backup export strips them.
- Main-process synchronous database and full-backup work can block the event
  loop at scale; measure before claiming performance characteristics.
