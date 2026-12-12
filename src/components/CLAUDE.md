# Reader and reusable UI

[Renderer](../CLAUDE.md) · [Adapter contract](../composables/useDocumentReader.ts)

## Unified local reader

| Component in `document/` | Responsibility |
|---|---|
| `DocumentReaderShell.vue` | Owns the toolbar, search, outline, error recovery and panel slots. Use declared capabilities to expose controls. |
| `RendererHost.vue` | Mounts the selected adapter and reports events and errors with the current generation. |
| `PdfDocumentRenderer.vue` | Wraps `PdfViewer.vue` for PDF.js rendering, page navigation, evidence and selection. Migrates the old position once. |
| `DocxDocumentRenderer.vue` | Sanitizes detached `docx-preview` output before attaching it to the shadow root. |
| `MarkdownDocumentRenderer.vue` | Renders sanitized Markdown and KaTeX with registered local images and raw HTML disabled. |

Implement `DocumentRendererExpose`. Check generation and abort state after
asynchronous work. Release listeners, observers and owned URLs in `dispose`.
`useDocumentReader` saves positions by document ID and source hash.
Keep document links free of native `href` attributes and open validated
HTTPS targets through `window.db.document.openExternalUrl`.

## Panels

- The PDF reader slots host `ChatPanel.vue`, `PaperAbstractPanel.vue` and
  `NotesPanel.vue`. Keep drafts and highlights in their [stores](../stores/CLAUDE.md).
  Preserve structured evidence locations when handling `ChatSources.vue` jumps.
- `WebQaPanel.vue` and `WebAbstractPanel.vue` use the live-page composables.
  `MarkdownContent.vue` resolves web images with `webSummary:readAsset` and
  the summary ID. PDF images use `documentSummary:readAsset` with
  `docling:readAsset` for historical images.
