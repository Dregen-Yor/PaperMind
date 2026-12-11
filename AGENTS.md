# Repository Guidelines

## Baseline and Architecture

This branch is based on `a9651fd` (PR #14) plus the unified local document
reader. PaperMind is a TypeScript, Vue 3, Pinia, and Electron desktop
application.

- `src/views/` contains six route screens; reusable UI belongs in
  `src/components/`. `src/components/document/` holds the shared
  `DocumentReaderShell`, `RendererHost`, and the PDF, DOCX, and Markdown
  renderer adapters.
- `src/stores/` contains seven Pinia stores. `document.ts` owns every local
  document and knowledge base; `highlight.ts` owns PDF highlights. `chat.ts`
  is still the main orchestration store for chat, providers, E-k5 retrieval,
  and standalone paper summary state.
- `src/types/` and selected pure modules under `src/utils/` are shared by the
  renderer, preload, Electron main process, and benchmark. Do not describe all
  of `src/` as renderer-only.
- `electron/` contains the main process, preload bridge, typed IPC handlers,
  the `papermind-document` protocol, native document import, DOCX preflight,
  Docling client, web capture, and SQLite layer.
- `bench/` is a Node/tsx evaluation project. Its product runner reuses
  production E-k5/Docling code; other runners are explicit baselines or
  historical experiments.
- `docs/architecture/` is the current architecture map. Update it when a
  runtime boundary, product path, IPC surface, or data model changes.

Local PDF, DOCX, and Markdown documents share one `documents` domain, one
managed file layout, one route (`/library/:documentId`), and one reader shell.
The shell renders controls from the capabilities an adapter declares; it never
branches on a file extension. Displaying a document is local-only and makes no
Docling or other conversion request. Binary `.doc` is rejected with conversion
guidance. Web preview, snapshots, web QA, and web summaries are a separate
path and do not enter the renderer registry.

QA, E-k5 indexing, summaries, highlights, and notes are PDF-only. Do not add
or document these features for DOCX or Markdown without a design change.

The production paper-QA path is E-k5. It does not silently fall back to the
legacy PageIndex, passage, or semantic-tree paths. The production parsed
summary path uses `documentSummary` plus `requestParsedSummary` and currently
requires an OpenAI-compatible API.

## Database and IPC Changes

The current application schema has 22 tables. When changing a database or IPC API, check
all affected layers rather than treating TypeScript types as runtime
validation:

1. `electron/db/schema.ts` and the owning repository/API implementation.
2. `src/types/ipcContract.ts`, the shared channel/argument/result contract.
3. `electron/ipc.ts` and `electron/preload.ts`.
4. `src/types/db.d.ts` and `src/types/webPreview.d.ts` global declarations.
5. `src/tests/setup.ts` plus focused runtime-validation tests.

`electron/ipcSecurity.ts` validates the caller frame only. Payload validation
is distributed across handlers, repositories, and shared validators.

Every handler that indexes, summarizes, highlights, parses, or attaches a
conversation to a local document must pass the ID through
`requirePdfDocument` in `electron/db/index.ts` before it reads source bytes or
writes a row. A renderer-side type check or a hidden control is not
enforcement; add a direct-handler test in
`src/tests/ipcContract.scenario.test.ts` for any new PDF-only channel.

## Build, Test, and Development Commands

Ordinary development supports Node `>=24.22.1 <25` and npm `>=10.9.4 <12`.
The reproducible baseline for `.nvmrc`, lockfile maintenance, CI, and release is
Node `24.22.1` with npm `10.9.4`.

- `npm ci` installs the exact locked dependency graph and prepares the verified
  Electron/native runtime.
- `npm run verify:toolchain` checks the supported local range;
  `npm run verify:toolchain:exact` checks the reproducible baseline.
- `npm run dev` starts Vite and Electron.
- `npm run typecheck` runs strict Vue/TypeScript checks.
- `npm test` runs Vitest and script-level checks.
- `npm run build` checks icons, type-checks, bundles, and creates installers.
- `npm run bench` and `npm run bench:product` run evaluation CLIs.

Do not bypass the toolchain or `scripts/check-runtime.mjs` gates to make an
unsupported runtime pass.

## Coding and Testing Conventions

Use two-space indentation, single quotes, no semicolons, and trailing commas in
multiline structures. Prefer Vue `<script setup lang="ts">`, Composition API,
and explicit shared-data interfaces. Name components in PascalCase, utilities
in camelCase, and tests `*.test.ts`.

No standalone formatter or linter is configured. Match neighboring code.
Add focused Vitest coverage under `src/tests/` or `bench/src/tests/`. Mock
`window.db` and `window.preview` through `src/tests/setup.ts`.

For code changes, run `npm test` and `npm run typecheck`. For documentation-only
changes, validate links, referenced paths, Markdown structure, and
`git diff --check`; do not claim product tests passed unless they were run on
the supported runtime.

## Product Boundaries

- LLM credentials are stored locally in SQLite settings and exposed to the
  renderer because chat and parsed-summary requests are sent directly to the
  configured provider.
- Docling requests run in the main process and use only the project-maintained
  HTTPS contract in `config/docling-service.json`. Address, authentication and
  parser options are not user-configurable; do not add credentials, URL,
  timeout, OCR, formula, table, local-service, or SSH controls. The placeholder
  endpoint is expected to fail until deployment.
- Source files live under the managed `userData/documents/<id>/` directory as
  `source.pdf`, `source.docx`, or `source.md`, with registered Markdown images
  in `resources/`; metadata lives in SQLite. The renderer receives only
  `papermind-document://` URLs, never a filesystem path, and cannot submit
  bytes or paths for import or repair.
- Import limits are security policy with boundary tests: PDF 256 MiB, DOCX
  64 MiB, Markdown 16 MiB, plus the DOCX package budgets in
  `electron/docxPreflight.ts`. `docx-preview` and `jszip` are exact-pinned and
  checked by the install contract; upgrade them only with fixture and security
  regression tests.
- Document content is untrusted. DOCX output is sanitized in a detached tree
  before it enters the renderer-owned shadow root; Markdown keeps raw HTML
  disabled. Document links never carry a native `href`.
- Reading position is renderer `localStorage` state keyed by document ID and
  source hash, not a SQLite record.
- `electron/documentFiles.ts` provides staging, rollback, and startup recovery
  for selected cross-resource operations; it is not a filesystem/SQLite ACID
  transaction. `electron/db/documentMigration.ts` migrates pre-document
  libraries with a phase journal and never deletes the last verified copy of
  a source file.
- Backups use schema version 2 (documents, source bytes, Markdown resources)
  and still import version-1 paper backups. They exclude plaintext API keys by
  default and do not export `abstract_checkpoints`, render caches, or reading
  positions.

Never commit real credentials, user PDFs, databases, benchmark caches/results,
or generated bundles.

## Git Delivery

Use task branches and Conventional Commits. Preserve unrelated working-tree
changes. Stage explicit paths, inspect `git diff --cached`, and record only
verification actually performed. Commit, push, rewrite history, or force-push
only when explicitly authorized.
