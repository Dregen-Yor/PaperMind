[根目录](../../CLAUDE.md) > [src](../CLAUDE.md) > **views/**

# src/views/ — Route-Level Screens

The current application has six route views:

| View | Route | Responsibility |
|---|---|---|
| `LibraryView.vue` | `/library` | Knowledge bases, PDF/DOCX/Markdown import, type and status filtering, metadata |
| `DocumentReaderView.vue` | `/library/:documentId` | Unified reader for PDF, DOCX, and Markdown; PDF notes/highlights, chat, and summary |
| `ChatView.vue` | `/chat` | Multi-paper conversations and profile parameters |
| `ReadingMapView.vue` | `/reading-map` | PDF/web history aggregation and navigation |
| `WebPreviewView.vue` | `/web-preview` | Live/cached web reading, archive, QA, summary |
| `SettingsView.vue` | `/settings` | LLM profiles, E-k5, Docling, backup/restore |

## Ownership

- Views own route parameters, layout, and page-level selection.
- Persistent domain state belongs to stores, composables, or main-process
  repositories.
- Long-running work must retain the source/conversation ID captured before the
  first await; route changes must not retarget it.
- Library import is owned by `libraryImport`, not a view-local loop.
- Web history/QA/summary are owned by composables and source-keyed stores.
- Reading position is saved by `useDocumentReader` to `localStorage`, keyed by document ID and source hash; the PDF adapter consumes legacy positions once.

## Screen Notes

### Library

“导入文档” opens the native picker for PDF, DOCX, and Markdown; the renderer
never reads file bytes. Batch imports capture the target knowledge base, and
one failed file does not cancel the others. Cards show a format badge and can
be filtered by type. Re-importing a file whose managed source is missing
repairs the existing entry; otherwise the user chooses to open or skip the
duplicate. Import does not start indexing, summaries, or Docling.

### Reader

The reader registers one lazy adapter per document type and hands the
resolved document to `DocumentReaderShell`: `PdfDocumentRenderer` (wrapping
`PdfViewer`), `DocxDocumentRenderer`, and `MarkdownDocumentRenderer`.
`NotesPanel`, `PaperAbstractPanel`, and paper conversations mount through
capability-gated shell slots, so they appear only for PDF. DOCX and Markdown
use the full reading area. Source links can jump to exact PDF pages. A missing
source offers exact-hash repair through the native picker. Empty conversation
cleanup and stale async guards must remain document-scoped; a route change
while a document is loading disposes the old adapter and ignores its result.

### Chat

The multi-paper screen selects PDF documents and a conversation, while `ChatPanel`
and `ParamPanel` delegate generation to `chatStore`. Displayed “indexed” state
refers to current E-k5 readiness.

### Web preview

Explicit open/save actions capture a snapshot and then archive it through
`webQa`. Site navigation alone is not archived. Cached preview, QA, and
summary all remain bound to the selected snapshot.

### Settings

The settings page manages:

- OpenAI, Anthropic, and Ollama profiles;
- active chat/index profiles and E-k5 context budget/rebuild;
- the official Docling service address as read-only context and a connection test;
- default-redacted backup export, restore preview, and clear-data actions.

It does not expose the legacy semantic-tree controls or Hugging Face summary
token described by older documentation.

When changing visible behavior, update the corresponding component/store tests
and architecture documentation. Include screenshots for material UI changes.
