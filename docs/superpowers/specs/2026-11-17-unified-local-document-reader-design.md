# Unified Local Document Reader Design

- **Date:** 2026-11-17
- **Status:** Approved
- **Branch:** `feat/unified-document-parsing`

## 1. Intent

PaperMind currently treats PDF reading and web reading as separate products. This design unifies locally imported PDF, DOCX, and Markdown documents behind one library model and one reader shell while preserving the most appropriate renderer for each source format.

The work is about local document import and presentation. It does not create a canonical cross-format content AST and does not route display parsing through Docling or any other remote service.

## 2. Confirmed Decisions

- The first supported local formats are PDF, DOCX, and Markdown.
- Legacy binary `.doc` is not supported. The import error tells the user to convert it to `.docx`.
- Web pages keep the existing `WebPreviewView`, MHTML snapshot, web QA, and web summary flows.
- Local source files are copied into PaperMind-owned storage. The application never relies on the original user path after import.
- A new `documents` domain replaces the `papers` domain. Existing PDF IDs and related data are migrated rather than wrapped indefinitely by separate storage.
- All local formats share loading, errors, recovery, toolbar behavior, outline, search, selection, reading-position persistence, and display settings.
- PDF preserves its current paginated rendering. DOCX is rendered locally with best-effort Word layout fidelity. Markdown uses the existing safe Markdown and KaTeX rendering behavior.
- DOCX and Markdown do not participate in QA, E-k5 indexing, generated summaries, highlights, or notes in the first release. Existing PDF behavior remains available through capabilities.
- The unified display path makes no Docling request. Existing PDF summary functionality remains a separate product path and is not redesigned by this work.
- LibreOffice, Microsoft Word, Python, native compilers, and remote conversion services are not runtime dependencies.

## 3. Goals

1. Give every locally imported document one library identity, managed source file, route, reader shell, and lifecycle.
2. Preserve existing PDF reading, QA, summary, notes, highlights, and source-navigation behavior.
3. Add offline DOCX and Markdown import and reading on every supported desktop platform.
4. Make format-specific behavior explicit through renderer capabilities rather than scattered type checks.
5. Make missing, damaged, unsupported, oversized, and unsafe documents fail predictably without destabilizing the rest of the application.
6. Migrate existing databases and backups without losing PDF files or relationships.

## 4. Non-goals

- Pixel-identical Microsoft Word rendering.
- Support for `.doc`, RTF, ODT, EPUB, spreadsheets, or presentations in the first release.
- A shared semantic document AST across PDF, DOCX, and Markdown.
- DOCX/Markdown QA, E-k5 indexing, summaries, highlights, or notes.
- Changes to the current web preview, snapshot, web QA, or web summary architecture.
- Removal or redesign of the existing official Docling service used by PDF summary functionality.
- Editing source documents inside PaperMind.

## 5. Architecture

```text
LibraryView
  -> DocumentReaderView (/library/:documentId)
       -> DocumentReaderShell
            -> CommonReaderController
            -> CommonToolbar
            -> Outline/Search panel
            -> RendererHost
                 -> PdfDocumentRenderer
                 -> DocxDocumentRenderer
                 -> MarkdownDocumentRenderer
            -> capability-owned extension slots
                 -> existing PDF chat / summary / notes
```

The renderer process asks the main process for a validated `DocumentDescriptor` and a controlled source URL. A renderer registry resolves exactly one adapter from `descriptor.type`. `DocumentReaderShell` owns common lifecycle and UI state; an adapter owns only format-specific loading, rendering, search, navigation, selection, and position details.

The shell never branches on a file extension to implement product behavior. It reads declared capabilities and mounts named extensions. A new format can be added by registering a validated importer and renderer adapter without changing the shell state machine.

Web content remains on `/web-preview` and does not enter this registry.

## 6. Domain Model

### 6.1 Documents

The new table is conceptually:

```sql
CREATE TABLE documents (
  id                TEXT PRIMARY KEY,
  knowledge_base_id TEXT NOT NULL,
  type              TEXT NOT NULL CHECK(type IN ('pdf','docx','markdown')),
  title             TEXT NOT NULL DEFAULT '',
  creators          TEXT NOT NULL DEFAULT '[]',
  description       TEXT NOT NULL DEFAULT '',
  year              INTEGER NOT NULL DEFAULT 0,
  tags              TEXT NOT NULL DEFAULT '[]',
  status            TEXT NOT NULL DEFAULT 'unread',
  source_name       TEXT NOT NULL,
  source_hash       TEXT NOT NULL,
  source_size       INTEGER NOT NULL,
  added_at          INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  FOREIGN KEY (knowledge_base_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
);
```

The database stores a logical document identity, not an absolute filesystem path. `source_hash` is the SHA-256 of the exact imported source bytes. The pair of document ID and managed layout determines the file location.

### 6.2 Managed resources

Markdown local images copied at import time are registered in `document_resources`:

```sql
CREATE TABLE document_resources (
  id            TEXT PRIMARY KEY,
  document_id   TEXT NOT NULL,
  logical_path  TEXT NOT NULL,
  mime          TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  byte_length   INTEGER NOT NULL,
  UNIQUE(document_id, logical_path),
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
);
```

DOCX embedded resources remain inside the source DOCX package. PDF resources remain inside the PDF. Extracted renderer caches are derived data and do not belong in backups.

### 6.3 Existing relationship migration

Existing PDF document IDs remain unchanged. The schema migration performs these domain changes:

| Current storage | New storage |
| --- | --- |
| `papers` | `documents` with `type='pdf'` |
| `highlights.paper_id` | `highlights.document_id` |
| `paper_indexes` | `document_indexes` |
| `paper_trees` | `document_trees` |
| `paper_abstracts` | `document_abstracts` |
| `abstract_checkpoints.paper_id` | `abstract_checkpoints.document_id` |
| legacy `document_parses.paper_id` | `document_parses.document_id` |
| legacy `document_assets.paper_id` | `document_assets.document_id` |
| `conversations.paper_ids` | `conversations.document_ids` |
| persisted source JSON `paperId` | `documentId` |
| summary source kind `paper` | summary source kind `document` |
| summary `paper_id` | summary `document_id` |

Knowledge bases and every `web_*` table remain unchanged. Runtime capability checks allow only `type='pdf'` IDs in the existing QA, index, summary, note, and highlight paths during the first release.

## 7. Managed File Layout and Protocol

```text
userData/documents/<documentId>/
  source.pdf | source.docx | source.md
  resources/
    <resourceId>.<safe-extension>
```

The main process exposes controlled reads through a privileged protocol:

```text
papermind-document://<documentId>/source
papermind-document://<documentId>/resources/<resourceId>
```

The protocol handler resolves a document and resource through SQLite, derives the expected managed path, rejects unknown IDs and roles, rejects path separators in identifiers, verifies containment after path resolution, and refuses symbolic links. It supplies a fixed MIME type, supports byte ranges where the renderer needs them, and never serves arbitrary paths from a URL.

Renderer code does not receive the original import path or the managed absolute path.

## 8. Shared Contracts

```ts
export type LocalDocumentType = 'pdf' | 'docx' | 'markdown'

export interface DocumentDescriptor {
  id: string
  type: LocalDocumentType
  title: string
  sourceName: string
  sourceHash: string
  sourceSize: number
  sourceUrl: string
}

export interface DocumentCapabilities {
  outline: boolean
  search: boolean
  selection: boolean
  paginated: boolean
  zoom: boolean
  typography: boolean
  highlights: boolean
  notes: boolean
  qa: boolean
  summary: boolean
}

export type DocumentPosition =
  | { mode: 'page'; page: number; y?: number }
  | { mode: 'flow'; anchor?: string; scrollRatio: number }

export interface DocumentLocation {
  position: DocumentPosition
  quote?: string
}

export interface DocumentRendererAdapter {
  readonly type: LocalDocumentType
  readonly capabilities: DocumentCapabilities
  load(source: DocumentDescriptor, generation: number): Promise<void>
  outline(): Promise<DocumentOutlineItem[]>
  search(query: string): Promise<DocumentSearchResult[]>
  navigate(location: DocumentLocation): Promise<void>
  getPosition(): DocumentPosition
  restorePosition(position: DocumentPosition): Promise<void>
  getSelection(): DocumentSelection | null
  dispose(): Promise<void>
}
```

The concrete Vue integration may use component refs and composables, but it must preserve this ownership boundary. Search results and selections contain plain text plus a typed location; they never return arbitrary HTML.

PDF declares all existing PDF capabilities. DOCX and Markdown initially declare outline, search, selection, and typography only.

## 9. Reader Components

### 9.1 DocumentReaderView

`ReaderView.vue` becomes `DocumentReaderView.vue` and continues to own the `/library/:documentId` route. It loads document metadata, binds route changes to a generation, and supplies PDF-only chat/summary/note extensions when capabilities permit.

### 9.2 DocumentReaderShell

The shell owns:

- loading skeleton and reader-level error cards;
- toolbar, document title and format marker;
- outline and search panel;
- mobile content/extension-pane switching;
- common external-open and repair commands;
- reading-position persistence keyed by `documentId + sourceHash`;
- renderer creation and disposal;
- generation checks that prevent stale async work from updating a new route.

### 9.3 RendererHost and registry

The registry maps one validated document type to one lazy renderer component. Duplicate registrations and an unknown type are startup/configuration errors, not fallbacks. A renderer exception is contained inside the host and becomes a `RENDERER_FAILED` state without destroying the library route or other stores.

## 10. Import Flow

```text
LibraryView
  -> document:selectAndImport(knowledgeBaseId)
  -> native open dialog (.pdf, .docx, .md, .markdown)
  -> validate each selected source
  -> copy to transaction staging
  -> hash and revalidate staged bytes
  -> insert document/resource metadata
  -> atomically rename staging directory
  -> return per-file result
```

The main process owns file selection and import. Large source bytes do not cross renderer IPC as Base64. Batch import reports success or failure independently for every file; one invalid file does not roll back another valid import.

Validation uses content, not only extension or MIME:

- PDF starts with a valid PDF header and passes the existing PDF metadata checks.
- DOCX is a ZIP package containing `[Content_Types].xml` and `word/document.xml` with only contained normalized entry paths.
- Markdown is valid UTF-8, contains no NUL byte, and is within the configured source limit.
- `.doc`, encrypted or damaged packages, extension/signature mismatches, and oversized sources receive explicit error codes.

Initial safety budgets are explicit and covered by boundary tests:

- PDF source: 256 MiB;
- DOCX source: 64 MiB compressed, at most 10,000 entries, 64 MiB per entry, 512 MiB total expanded data, and a maximum 200:1 entry compression ratio;
- DOCX XML part: 32 MiB per part, 250,000 elements, and depth 256; DTD and entity declarations are rejected;
- Markdown source: 16 MiB;
- Markdown local image: 12 MiB each and 128 MiB total per document.

A DOCX package is preflighted against these budgets before the renderer receives it. Future changes to a budget are security-policy changes with dedicated tests, not incidental parser tuning.

## 11. Format Renderers

### 11.1 PDF

`PdfViewer.vue` is wrapped by `PdfDocumentRenderer` rather than rewritten. The adapter translates current page navigation, outline, text search, selection, highlights, and source navigation into the shared contract. Existing localStorage positions are migrated once to the new `documentId + sourceHash` key.

PDF chat, summary, notes, E-k5, highlights, and citation navigation remain behaviorally unchanged. The display adapter itself never calls Docling.

### 11.2 DOCX

The DOCX renderer uses exact-pinned pure JavaScript dependency `docx-preview@0.4.1` through its stable `renderAsync` boundary. The project is designed to render DOCX to HTML with best-effort semantic and visual fidelity, but its own documentation notes HTML and Word layout differences and incomplete real-time page breaking. PaperMind therefore does not promise pixel-identical Word layout.

Security and stability rules:

- main-process ZIP preflight runs before renderer loading;
- external file access is never enabled;
- `renderAltChunks` is disabled;
- emitted links are intercepted and validated before external opening;
- rendering first targets a detached container; unsafe elements, event attributes, external CSS URLs, scriptable URLs, and unapproved resource schemes are removed before activation;
- only the sanitized DOM and scoped styles are copied into a renderer-owned shadow root;
- images and fonts use object/data URLs created from package bytes, then are revoked on disposal;
- the dependency is pinned exactly and upgraded only with fixture and security regression tests;
- PaperMind uses only the stable public render entry point and does not depend on the library's unstable parsed-document internals.

The renderer derives outline anchors from rendered heading elements, builds a normalized plain-text search index after rendering, and maps selections to stable DOM-path-plus-text context locations for the current source hash. It renders headers, footers, footnotes, endnotes, tables, images, lists, styles, and manual page breaks when the source and library support them. Unsupported Word constructs produce non-fatal warnings or omissions rather than fabricated content.

The upstream project documents the stable `renderAsync` API and current layout limitations: <https://github.com/VolodymyrBaydalka/docxjs>.

### 11.3 Markdown

The Markdown renderer reuses the existing Markdown/KaTeX parser and sanitization. Raw HTML remains disabled. It generates stable heading anchors, a plain-text search index, and flow positions.

At import time, relative image references are normalized against the selected Markdown file's directory. Only regular files contained under that directory may be copied. Absolute paths, parent traversal, symbolic links, and unsupported image formats are rejected. Copied references are rewritten to registered `papermind-document` resource URLs.

HTTPS images may be displayed online with no referrer but are not downloaded, registered, or included in backups. `file:`, `javascript:`, active SVG, inline event handlers, and unknown protocols are rejected.

## 12. Common State and Error Model

```text
idle -> loading -> ready -> reloading
                  |        |
                  +--------+

loading/reloading -> missing | unsupported | corrupt | access-denied | renderer-error
```

```ts
export type DocumentErrorCode =
  | 'DOCUMENT_NOT_FOUND'
  | 'SOURCE_FILE_MISSING'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_SIGNATURE'
  | 'CORRUPT_DOCUMENT'
  | 'RESOURCE_MISSING'
  | 'ACCESS_DENIED'
  | 'SIZE_LIMIT_EXCEEDED'
  | 'RENDERER_FAILED'
```

Adapters return typed errors and never open their own modal dialogs. The shell maps errors to consistent actions:

- missing source: locate the original file;
- corrupt source: re-import as a new document or open externally;
- missing Markdown resource: keep readable text and mark the missing image;
- unsupported format: show the supported-format list;
- renderer failure: retry or open the managed source externally.

A repair file must have the same type and exact SHA-256 as the recorded source before it can restore the existing document ID. Different bytes are imported as a new document. Successful repair invalidates derived render caches but preserves metadata and PDF relations.

Errors shown to users do not include absolute paths, internal stacks, document fragments, or secret configuration.

## 13. UI Behavior

Desktop layout:

```text
top:   back | title | format | open externally | display settings
left:  outline / search results
main:  active format renderer
right: capability-owned extension pane
```

PDF retains the existing chat/summary/notes pane. DOCX and Markdown use the full reading area and do not show disabled feature controls. Mobile mode reuses one content/extension switch owned by the shell.

PDF uses zoom and page controls. DOCX and Markdown use font scale and content-width controls. The toolbar renders controls from capabilities; it does not render disabled actions that can never succeed.

## 14. Migration and Crash Recovery

The migration runs before the main window opens and is versioned independently from ordinary `CREATE TABLE IF NOT EXISTS` initialization.

1. Write an atomic migration journal containing the old schema version, document IDs, old paths, staging paths, expected hashes, and phase.
2. Copy every old `papers/<id>.pdf` to a per-document staging directory. Do not remove the old PDF.
3. Verify every staged hash against the existing `file_hash` when present; compute and record a missing hash.
4. In one SQLite transaction, create and populate the new domain tables, rebuild affected foreign-key tables, normalize persisted JSON identifiers, and retain old tables under private migration names.
5. Mark the journal `db_committed`, then atomically rename each staged directory into `documents/<id>`.
6. Verify all managed sources through the same read path used by the application.
7. In a final SQLite transaction, remove private legacy tables and advance the schema version.
8. Only after both transactions and file verification succeed, remove old PDF files and the journal.

Startup recovery is phase-driven:

- before database commit: remove staging and continue using the old schema/files;
- after database commit but before file finalization: finish directory renames from staging while old PDFs remain available;
- if finalization cannot complete: restore the retained legacy tables and continue using old PDFs;
- after verification: finish idempotent old-file cleanup.

Migration never deletes the last verified copy of a source file. Tests inject failures at every phase boundary.

## 15. Backup and Restore

- New exports use a bumped backup schema with documents, managed source bytes, registered Markdown resources, and document-based relations.
- The importer accepts both the prior paper/PDF backup and the new document backup.
- Legacy backups are normalized and validated completely before any destructive restore step.
- New exports do not generate the legacy paper format.
- Derived DOCX DOM, PDF rendering data, search indexes owned only by the display layer, and localStorage reading positions are not backup content.
- Existing API-key removal and summary compatibility behavior remain unchanged.

## 16. Testing Strategy

### Unit tests

- state reducer and stale-generation rejection;
- renderer registration and capability gating;
- document-position serialization and source-hash invalidation;
- PDF/DOCX/Markdown signature validation;
- DOCX ZIP traversal, entry-count, expansion, XML-complexity, altChunk, external relationship, and dangerous-link cases;
- Markdown UTF-8, traversal, symlink, resource rewrite, unsafe HTML, URL scheme, and missing-resource cases;
- controlled protocol containment and range behavior.

### Repository and migration tests

- existing PDF row and ID preservation;
- every foreign key and persisted source-reference migration;
- legacy and new backup import;
- export round trip for all three local formats;
- migration journal recovery before/after each phase;
- duplicate, missing, changed, and corrupted source files;
- removal of a document and all owned resources.

### Component tests

- shell loading, ready, typed-error, retry, repair, and disposal states with fake adapters;
- capability-driven toolbar and extension slots;
- route changes while an adapter is loading;
- outline, search, selection, and position restoration for every renderer;
- PDF reader parity for existing page, source, highlight, chat, summary, and notes behavior;
- DOCX semantic/visual fixtures and Markdown resource fixtures.

### Integration and cross-platform tests

- import and open one real fixture of each supported format;
- batch import with mixed success/failure;
- external-open and exact-hash repair;
- application restart and position restoration;
- Windows x64, Linux x64, macOS Intel, and macOS Apple Silicon `npm ci`, tests, type checks, and source builds;
- packaged-app smoke tests confirm all renderers and required pure-JavaScript dependencies are included.

## 17. Delivery Phases

### Phase 1: document storage and migration

Introduce the document schema, managed files, protocol, IPC, backup compatibility, and migration recovery while the current PDF page remains the visible reader.

### Phase 2: reader shell and PDF adapter

Introduce capabilities, state handling, common toolbar/panels, and a PDF adapter. The gate is complete PDF behavioral parity.

### Phase 3: Markdown

Add Markdown import, managed local resources, safe rendering, outline, search, selection, and flow-position restoration.

### Phase 4: DOCX

Add exact-pinned local DOCX rendering, package preflight, output confinement, outline, search, selection, and flow-position restoration.

### Phase 5: compatibility cleanup and documentation

Remove paper-domain APIs that have no callers, update all AGENTS/CLAUDE/architecture/user documentation, and keep only compatibility code required for old backups or still-active PDF product paths.

Each phase must leave the application buildable, testable, and usable. Later phases do not begin by bypassing a failed migration or PDF parity gate.

## 18. Acceptance Criteria

- PDF, DOCX, and Markdown appear in one local library and open through one route and shell.
- PDF preserves all current product behavior.
- DOCX and Markdown source content plus managed local resources import and render offline without Docling or another remote parser. Optional HTTPS images in Markdown may be absent while offline without preventing the rest of the document from rendering.
- DOCX/Markdown support outline, search, selection, reading-position restoration, and display settings.
- Web preview and web persistence behavior are unchanged.
- Missing, damaged, unsupported, oversized, and unsafe sources produce typed recoverable errors.
- Existing PDF IDs, files, conversations, messages, highlights, indexes, trees, summaries, and backups migrate without loss.
- A crash at any migration phase leaves either the verified old representation or a recoverable new representation.
- No supported installation requires Word, LibreOffice, Python, a compiler toolchain, or an additional service.
- No generated bundle, source document, user database, or absolute local path is committed to the repository.

## 19. Principal Risks and Controls

| Risk | Control |
| --- | --- |
| Schema and filesystem migration diverge | Phase journal, retained legacy tables/files, phase fault injection |
| PDF behavior regresses during shell extraction | PDF adapter first, explicit parity gate, existing tests retained |
| DOCX package exhausts memory or injects active content | main-process preflight, exact dependency pin, altChunk/external access disabled, confined sanitized output |
| Markdown reads files outside its import root | containment checks, no symlinks, registered resources only |
| Capability checks are bypassed by direct calls | validate document type in main-process QA/index/summary/highlight handlers |
| New domain rename makes backup incompatible | versioned export plus legacy importer |
| Work expands into universal document semantics | no shared content AST and no non-PDF intelligence features in this release |

## 20. Decision Summary

The design chooses a clean document-domain migration and a shared reader lifecycle, not a universal parser. Format renderers retain their native strengths, and only their externally visible reading operations are unified. This produces a consistent UI and failure model without flattening PDF, DOCX, and Markdown into a lossy intermediate representation.
