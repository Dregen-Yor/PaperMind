# Utilities and shared logic

[Renderer](../CLAUDE.md) · [Data flow](../../docs/architecture/data-flow.md)

Check Electron and benchmark imports before introducing browser or Node
side effects. Keep shared validators usable in every consuming runtime.

- **Reading.** `documentReader.ts` defines state transitions and position keys.
  `readingPosition.ts` migrates legacy PDF positions. `docxRenderPolicy.ts`
  sanitizes DOCX DOM and CSS. `markdownDocumentResources.ts` shares image
  token handling across import and display. `documentMarkdown.ts` builds the
  reading model. Both flow renderers search with `documentTextIndex.ts`.
- **PDF retrieval.** [The SAG2 index loader](sag2/store.ts) validates stored
  records or rebuilds from source. `ragPipeline.ts` runs desktop retrieval
  in `sag2` mode. [Evidence selection](sag2/retrieve.ts) uses BM25 candidates
  and the chat model or optional JEV / System One. Preserve sentence and page
  provenance in [citations](sag2/citations.ts). E-k5 and semantic trees
  remain separate evaluation paths.
- **Summaries.** `multimodalPdfSummary.ts` uses `visualSummaryPdf.ts` for
  local page text and images. `parsedSummary.ts` sends prepared materials to
  the selected OpenAI-compatible model. `doclingDocument.ts` supplies shared
  data types and validation. `doclingConfig.ts` validates the project-owned
  benchmark contract and rejects credentials.
- **Web and providers.** `liveWebSource.ts` derives source metadata.
  `webQaPrompt.ts` builds prompts from the current page and conversation.
  `serviceSecurity.ts` validates service URLs, `providerStreams.ts` handles
  streamed responses and `exportSanitize.ts` redacts default backups.
