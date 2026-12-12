# Route views

[Renderer](../CLAUDE.md) · [Routes](../router/CLAUDE.md) · [Stores](../stores/CLAUDE.md)

| View | Responsibility |
|---|---|
| `LibraryView.vue` | Knowledge bases, format and status filters, metadata and native import through `libraryImport`. |
| `DocumentReaderView.vue` | Register three lazy adapters and supply the [reader shell](../components/CLAUDE.md) with a document descriptor. Mount QA, summary and notes slots only for PDF. |
| `ChatView.vue` | Select PDF documents and a conversation. Delegate generation to the chat store. |
| `ReadingMapView.vue` | Aggregate PDFs and web pages, filter stars and check that the target still exists before navigation. |
| `WebPreviewView.vue` | Coordinate the live preview, page history, QA and summaries. Read current page content for new requests. |
| `SettingsView.vue` | Model profiles, SAG2 retrieval budget, index rebuild, optional JEV configuration and test, backup, restore and data clearing. |

Keep route selection and layout here. Bind asynchronous work to the original
document, conversation or page and navigation generation. Test switching
sources mid-request and returning to a deleted entry.
