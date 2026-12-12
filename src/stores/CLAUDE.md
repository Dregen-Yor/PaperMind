# Pinia stores

[Renderer](../CLAUDE.md) · [Data flow](../../docs/architecture/data-flow.md)

The eight Pinia stores keep state scoped to its owner across route changes.

| Store | Ownership |
|---|---|
| `document.ts` | Knowledge bases and all local documents. `pdfDocuments` is a derived subset. Reconcile native reads against per-document revisions. |
| `libraryImport.ts` | Queued native imports, target knowledge base per batch, progress and duplicate handling. |
| `libraryWorkspace.ts` | Library filters, selection, delayed deletion and undo. |
| `highlight.ts` | Shared PDF highlights per document, note autosave and retry. |
| `chat.ts` | Model profiles, conversation runs, SAG2 retrieval with optional JEV, answers and PDF summary orchestration. |
| `chatDrafts.ts` | Per-conversation input and selected context. |
| `webQaDrafts.ts` | In-memory drafts keyed by entry URL and session, including new conversations. |
| `visualSummary.ts` | Local PDF text and page-image preparation, generation, caching and cancellation. |

Allow one active run per conversation. Capture document IDs, chat profile
and evidence selection settings at the start of each run. Persist partial replies
and terminal states against the original conversation. Preserve draft edits made
in flight.

`generatePaperAbstract` delegates generation to `visualSummary.ts`. Serialize
requests per source and discard stale results after cancellation. The PDF
summary uses an OpenAI-compatible model with image input. Live web summaries
use [useWebSummary](../composables/useWebSummary.ts) and `window.db.webSummary`.
