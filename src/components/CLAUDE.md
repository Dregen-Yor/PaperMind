[根目录](../../CLAUDE.md) > [src](../CLAUDE.md) > **components/**

# src/components/ — Reusable UI

There are 12 reusable Vue components at the top level:

| Component | Responsibility |
|---|---|
| `PdfViewer.vue` | Incremental pdfjs rendering, selection, highlights, source navigation |
| `ChatPanel.vue` | Conversation input/output, streaming state, retry/continue, command entry |
| `ChatProfileSelect.vue` | Compact active-profile switcher |
| `ChatSources.vue` | Structured source chips and jump events |
| `ParamPanel.vue` | Chat generation parameters |
| `MarkdownContent.vue` | Sanitized Markdown/KaTeX and local summary assets |
| `NotesPanel.vue` | Notes and shared highlight state |
| `PaperMetadataEditor.vue` | Metadata editing for any local document; PDF keeps paper wording |
| `PaperAbstractPanel.vue` | Parsed PDF summary lifecycle |
| `WebAbstractPanel.vue` | Historical live-web summary lifecycle |
| `WebQaPanel.vue` | Page-owned QA sessions and per-question source metadata |
| `ReadingStarMap.vue` | Star-map canvas and list representation |

## document/ — Unified Reader

| Component | Responsibility |
|---|---|
| `DocumentReaderShell.vue` | Capability-driven toolbar, outline/search, typography, typed error cards and recovery actions, mobile panes, extension slots |
| `RendererHost.vue` | Mounts one adapter per generation and contains its render errors |
| `PdfDocumentRenderer.vue` | Translates the shared contract into `PdfViewer` operations |
| `DocxDocumentRenderer.vue` | Verifies source bytes, renders with `docx-preview` into a detached tree, sanitizes, attaches to its own shadow root |
| `MarkdownDocumentRenderer.vue` | Verifies source bytes, renders with the shared safe Markdown/KaTeX parser |

An adapter exposes `DocumentRendererExpose` (see
`src/composables/useDocumentReader.ts`): `capabilities`, `load`, `outline`,
`search`, `navigate`, `getPosition`, `restorePosition`, `getSelection`,
`dispose`, and optional zoom/typography setters. Rules:

- The shell reads capabilities; it never branches on document type. Do not
  render a control an adapter cannot honor.
- DOCX and Markdown declare outline, search, selection, and typography only.
  They never mount the QA, summary, or notes slots.
- Every await in `load` is followed by a currency check; a retired adapter
  must not write to the DOM. `dispose` aborts fetches, clears content, and
  revokes object URLs.
- Document content is untrusted. Sanitize before attaching, keep links
  without a native `href`, and open only validated HTTPS URLs through
  `window.db.document.openExternalUrl`.
- Search results and selections carry plain text and a typed location, never
  HTML.

## Important Boundaries

- `PdfViewer` owns PDF.js rendering, cache, evidence and selection. In managed mode,
  `PdfDocumentRenderer` exposes narrow operations and `DocumentReaderShell` owns
  controls and hash-keyed reading position. The legacy standalone mode retains
  the original toolbar and position utilities. Highlights come from the
  `highlight` store and persist through `window.db.highlight`.
- `ChatPanel` does not own conversation persistence; it calls `chatStore`.
  Draft text belongs to `chatDrafts` and is keyed by conversation.
- `MarkdownContent` resolves only allow-listed local summary assets through
  `documentSummary:readAsset` or `webSummary:readAsset`. It must not render
  arbitrary filesystem paths.
- Source links use `SourceRef`. Jumpability requires a `documentId` and numeric
  start page; pure labels remain non-interactive. References saved with the
  older `paperId` field are read as `documentId`.
- Paper summaries use `visualSummary`; web summaries use `useWebSummary` and
  the transient live-preview preparation path.

## Editing Guidance

- Keep route-level data loading and layout in `views/`.
- Keep persistent business state in stores/composables, not component-local
  copies.
- Preserve keyboard, focus, reduced-motion, and screen-reader behavior.
- Add component tests for state ownership, stale async responses, failure
  feedback, and source navigation when changing interactions.
