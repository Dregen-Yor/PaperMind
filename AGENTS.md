# Repository Guidelines

## Architecture and ownership

PaperMind uses TypeScript, Vue 3, Pinia, Electron and SQLite. Start with the
[architecture overview](docs/architecture/overview.md) and
[module map](docs/architecture/modules.md). Keep `docs/architecture/` in sync
with runtime boundaries, product flows, IPC and data model changes.

- `src/views/` contains six route screens. Reusable UI lives in
  `src/components/`. `src/types/` and selected pure modules under `src/utils/`
  are shared with Electron and the Node benchmark.
- `src/stores/` contains 8 Pinia stores. `document.ts` owns all local documents
  and knowledge bases. `highlight.ts` owns PDF highlights and notes. `chat.ts`
  orchestrates profiles, conversations, SAG2 and paper summary actions.
  `visualSummary.ts` prepares PDF materials and manages generation.
- `electron/` owns application lifecycle, preload, IPC, managed files,
  import and recovery, the document protocol, isolated web preview and SQLite.
- `bench/` hosts separate evaluation CLIs. `npm run bench:product` exercises
  the historical E-k5 and Docling pipeline. Only that CLI can request the
  fixed conversion service in `config/docling-service.json`. Keep Docling
  settings and credentials out of the desktop UI. Desktop Docling IPC is
  limited to `docling:readAsset` for historical images.

## Product boundaries

- PDF, DOCX and Markdown share the `documents` domain, `/library/:documentId`
  and `DocumentReaderShell`. The shell owns the toolbar and shows controls
  based on adapter capabilities. Keep display parsing local. Markdown HTTPS
  images may load over the network. Reject binary `.doc` with conversion guidance.
- Local document QA, indexing, summaries, highlights and notes are PDF-only.
  The application uses SAG2 with local BM25 and the chat model for evidence
  decisions by default. Optional JEV / System One receives queries and
  candidate passages. The chat model writes the answer. Do not silently
  fall back to legacy retrieval or switch a failed JEV run to another service.
- The reader's 论文摘要 panel prepares PDF text and full-page images locally.
  `requestParsedSummary` sends text and images for all pages to the selected
  OpenAI-compatible multimodal model, plus prior output for continuation.
  `documentSummary` stores materials, assets, task state and reports.
- Web pages stay outside the local renderer registry. Read the live page
  for each question or summary. Keep page metadata, conversation history,
  source metadata, summaries and their referenced images. Never archive
  the page body, HTML snapshots or transient summary candidates.
- The renderer calls chat providers directly. JEV uses dedicated main-process
  request and cancel channels. LLM and JEV credentials are stored
  in plaintext SQLite settings and are visible to the renderer. Keep them
  out of logs, fixtures and repository files.

## Database and IPC changes

The current schema has 23 tables. `window.db` exposes 14 namespaces with 66
invoke channels. `window.preview` adds 10 invoke channels for 76 total.
`preview:state` and `document:opened` are separate one-way events. See the
[IPC inventory](docs/architecture/modules.md#ipc-surface).

Check all affected layers for each change.

1. `electron/db/schema.ts` and the owning repository or service.
2. `src/types/ipcContract.ts` and its shared argument and result types.
3. `electron/ipc.ts` and `electron/preload.ts`.
4. `src/types/db.d.ts` and `src/types/webPreview.d.ts`.
5. `src/tests/setup.ts`, `src/tests/ipcContract.types.ts` and focused runtime tests.

`electron/ipcSecurity.ts` checks the caller frame. Validate payloads in
handlers, repositories and shared validators. For PDF-only operations,
including conversation attachments, enforce the document type through
`requirePdfDocument` in `electron/db/index.ts` before reading source bytes
or writing records. Cover new channels directly in
`src/tests/ipcContract.scenario.test.ts`, including rejection of other formats.

## Storage and recovery

- Native pickers own import and repair. Never accept renderer-supplied paths
  or bytes for those operations. Keep sources and registered Markdown images
  under `userData/documents/<id>/`. Expose managed content for display through
  `papermind-document://` URLs. `document:readPdfSource` returns base64 PDF
  bytes for indexing and summary preparation. Keep managed paths private.
- Source limits are PDF 256 MiB, DOCX 64 MiB and Markdown 16 MiB. Enforce
  the [resource budgets](docs/architecture/data-flow.md) on import and
  restore. Changes to `electron/docxPreflight.ts` limits or the exact pins for
  `docx-preview` and `jszip` require fixture and security regression tests.
- Treat document content as untrusted. Sanitize detached DOCX output before
  mounting it in a shadow root. Disable raw Markdown HTML. Route validated
  document links through the main process without a native `href`.
- `electron/documentFiles.ts` coordinates staging, rollback and startup
  recovery across files and SQLite. Do not assume cross-resource atomicity.
  `electron/db/documentMigration.ts` journals legacy migration phases.
  Preserve the last verified source copy throughout recovery.
- Export v3 and validate v1/v2/v3 imports before replacing current data.
  Default exports redact configured keys and tokens. Preserve legacy trees
  and summary data. Exclude `abstract_checkpoints`, display caches and
  `localStorage` reading positions keyed by document ID and source hash.

## Build, test and development

Development supports Node `>=24.22.1 <25` and npm `>=10.9.4 <12`.
Use Node `24.22.1` with npm `10.9.4` for `.nvmrc`, lockfile changes, CI and release.

- Run `npm run verify:toolchain` and `npm ci` for a locked install. Use
  `npm run verify:toolchain:exact` for the reproducible baseline. Never bypass
  the toolchain or `scripts/check-runtime.mjs` gates.
- `npm run dev` starts Vite and Electron. `npm run build` checks icons and
  types, bundles and creates installers.
- Run `npm test` and `npm run typecheck` for code changes. For documentation,
  run `npm run test:architecture`, `npm run test:install` and `git diff --check`.
  Check Markdown structure, links and paths. Report only actual verification.
- Use two spaces, single quotes, no semicolons, multiline trailing commas,
  Vue `<script setup lang="ts">` and explicit shared interfaces. Use PascalCase
  components, camelCase utilities and focused `*.test.ts` Vitest cases under
  `src/tests/` or `bench/src/tests/`. Mock `window.db` and `window.preview`
  through `src/tests/setup.ts`. Follow neighboring code for formatting.

## Git delivery

Follow the [contribution guide](docs/guides/contributing.md). Use task
branches and Conventional Commits. Preserve unrelated work. Stage explicit
paths and inspect `git diff --cached` before any authorized commit. Commit,
push, rewrite history or force-push only with explicit authorization.
Never commit real credentials, user PDFs, databases, benchmark caches or
results, or generated bundles.
