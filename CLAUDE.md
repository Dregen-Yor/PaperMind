# PaperMind

> Architecture baseline: PR #14, the official Docling service refactor, and
> the unified local document reader.
> The authoritative architecture map is under [`docs/architecture/`](docs/architecture/overview.md).

PaperMind is a local-first academic reading assistant built with Vue 3, Pinia,
TypeScript, Electron, and SQLite. Local PDF, DOCX, and Markdown source files
remain on disk under managed storage; metadata, conversations, highlights,
indexes, summaries, and archived web content live in SQLite.

## Runtime Boundaries

```text
Renderer (Vue + Pinia)
  ├─ views/components
  ├─ stores and product orchestration
  ├─ direct LLM/provider fetches
  └─ window.db / window.preview
               │ typed contextBridge IPC
Electron main/preload
  ├─ sender checks and IPC handlers
  ├─ SQLite + managed document files
  ├─ papermind-document protocol
  ├─ native document import and DOCX preflight
  ├─ official Docling HTTPS client
  └─ isolated web preview and snapshot capture
```

`src/` is not a pure renderer boundary: `src/types/` and selected pure
`src/utils/` modules are imported by Electron and benchmark code. There is no
dedicated shared package yet.

## Current Product Paths

### Local document reading

`LibraryView` imports PDF, DOCX, and Markdown through the native picker
(`document:selectAndImport`); the main process validates, hashes, and copies
each file into `userData/documents/<id>/`. Binary `.doc` is rejected with
conversion guidance.

`DocumentReaderView` owns `/library/:documentId` and mounts
`DocumentReaderShell`, which resolves one lazy adapter per document type:

- `PdfDocumentRenderer` wraps `PdfViewer` (paginated, zoom, all PDF features);
- `DocxDocumentRenderer` renders with `docx-preview` into a detached tree,
  sanitizes it, and attaches it to its own shadow root (best-effort Word
  layout, not pixel-identical);
- `MarkdownDocumentRenderer` reuses the shared safe Markdown/KaTeX parser.

All three share loading and typed errors, outline, search, selection,
reading-position persistence, and display settings. The shell shows only the
controls an adapter's capabilities declare. Display parsing is local-only: it
makes no Docling or other remote request.

QA, E-k5 indexing, summaries, highlights, and notes are PDF-only.
`requirePdfDocument` in `electron/db/index.ts` enforces this in the main
process for every such IPC handler. Web preview is a separate, unchanged path.

### Paper question answering

`chat.ts` loads or builds an E-k5 index, then calls `runRagPipeline` with
`retrievalMode: 'ek5'`:

1. Extract PDF pages and verified heading candidates.
2. Build leaf heading groups.
3. Optionally rewrite a multi-turn query before retrieval.
4. Embed heading paths and score with dense similarity plus BM25.
5. Fuse ranks with RRF and select the top five groups.
6. Send the selected original text to the configured chat model.

The legacy PageIndex, passage, and semantic-tree branches remain for tests,
benchmarks, and compatibility. They are not silent production fallbacks.

### Parsed summaries

PDF and archived HTML share the parsed-summary pipeline:

1. `documentSummary:parse` runs in the main process.
2. PDF uses the fixed official Docling service; HTML parses the saved snapshot/MHTML locally.
3. Materials and original images are cached in
   `document_summary_records` / `document_summary_assets`.
4. `visualSummary` calls `requestParsedSummary` directly from the renderer.
5. Reports and task markers are saved back through `documentSummary`.

The current request path requires an OpenAI-compatible API. The old Hugging
Face T5 helper, `abstractCheckpoint`, and legacy Docling tables are not the
active unified-summary path.

## Module Index

| Module | Responsibility |
|---|---|
| [`electron/`](electron/CLAUDE.md) | Main process, preload, IPC, document protocol/import, Docling, web capture |
| [`electron/db/`](electron/db/CLAUDE.md) | 22-table SQLite schema, repositories, migration, backups, file recovery |
| [`src/`](src/CLAUDE.md) | Renderer application plus shared contracts and pure logic |
| [`src/stores/`](src/stores/CLAUDE.md) | Seven Pinia stores and product orchestration |
| [`src/views/`](src/views/CLAUDE.md) | Six route-level screens |
| [`src/components/`](src/components/CLAUDE.md) | Thirteen reusable UI components plus the `document/` reader shell and adapters |
| [`src/utils/`](src/utils/CLAUDE.md) | E-k5, RAG, parsing, document rendering policy, Markdown, provider and security utilities |
| [`src/router/`](src/router/CLAUDE.md) | Hash-mode route table |
| [`bench/`](bench/CLAUDE.md) | Product evaluation and explicit baselines |

## Commands

Ordinary development supports Node `>=24.22.1 <25` and npm `>=10.9.4 <12`.
The reproducible baseline for `.nvmrc`, lockfile maintenance, CI, and release
is Node `24.22.1` with npm `10.9.4`.

```bash
npm run verify:toolchain
npm ci
npm run dev
npm run typecheck
npm test
npm run build
npm run bench -- --task qa --dataset smoke --limit 5
npm run bench:product -- --help
```

Generated outputs are `dist/`, `dist-electron/`, `release/`, benchmark
`cache/`, `prepared/`, `results/`, and `minibatch/`.

## Shared Contracts

- `src/types/ipcContract.ts` is the compile-time IPC source of truth.
- `electron/ipc.ts` registers channels and enforces trusted caller frames.
- `electron/preload.ts` exposes typed wrappers.
- `src/types/db.d.ts` and `src/types/webPreview.d.ts` declare renderer globals.
- Runtime payload checks live in repositories and validators; types alone are
  not a security boundary.

Database/IPC changes normally require synchronized updates to the schema or
repository, IPC contract, handler, preload wrapper, test mock, and focused
runtime tests.

Handlers for PDF-only features must call `requirePdfDocument` before reading
source bytes or writing rows; cover new ones with a direct-handler test.

Document import budgets (PDF 256 MiB, DOCX 64 MiB, Markdown 16 MiB, and the
DOCX package limits in `electron/docxPreflight.ts`) are security policy. The
DOCX dependencies `docx-preview` and `jszip` are exact-pinned and verified by
the install contract.

The official Docling endpoint, authentication, 60-second limit, and
OCR/formula/table presets are project-maintained and not user-configurable.
They come only from `config/docling-service.json`; `https://docling.example.com`
is a deployment placeholder and is not expected to work yet.

## Known Architectural Debt

- `src/stores/chat.ts` still combines provider clients, run lifecycle,
  retrieval, settings, and summary command orchestration.
- `electron/db/index.ts` still aggregates several data domains.
- Product, compatibility, and experimental retrieval implementations share
  the same source tree.
- E-k5 `contextGroups` currently labels a multi-page group with its first page
  instead of emitting exact per-page pieces.
- File recovery coordinates SQLite and disk changes but cannot provide a true
  cross-resource ACID transaction.
- PDF-specific product concepts keep names such as `paperAbstract` and
  `PaperAbstractPanel`; storage and IPC fields use `documentId`.
- DOCX rendering is best effort and depends on `docx-preview`; real Word
  documents with complex layout need fixture-based verification.
- Real Docling + LLM end-to-end behavior and packaged Electron behavior remain
  deployment-time verification requirements.

Do not describe proposed `ConversationRunService` or `ProviderClient`
boundaries as implemented until those modules exist. Do not describe DOCX or
Markdown QA, summaries, highlights, or notes as available.

## Delivery Checks

For code changes, run `npm test` and `npm run typecheck` on the supported
runtime. For documentation-only changes, validate referenced paths, links,
Markdown, and `git diff --check`. Never report historical verification as a
fresh local result.
