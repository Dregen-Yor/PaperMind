# SQLite and managed files

[Main process](../CLAUDE.md) · [Schema and IPC](../../docs/architecture/modules.md) · [Recovery checks](../../docs/testing/database-recovery.md)

`initDb()` in `index.ts` opens `userData/papermind.db` with WAL and foreign keys.
The current schema in `schema.ts` has 23 tables. Count the final schema after
migration. The preparation template still contains a legacy web table.

- `document.ts` stores document metadata and Markdown resource registrations.
  Derive managed paths from IDs and types. Preserve the `requirePdfDocument`
  gate in `index.ts` for PDF source reads, indexing, highlights, summaries
  and conversation attachments.
- `documentMigration.ts` coordinates the legacy library migration with
  `documentSchemaMigration.ts`. Keep IDs stable and verify new copies before
  deleting old originals. `webQaMigration.ts` migrates legacy web history.
- [Document file recovery](../documentFiles.ts) uses a manifest and a
  `paper_file_transactions` commit marker for staged replacements and
  deletions. Recovery rolls back uncommitted changes and finishes committed
  cleanup. Missing-source repair uses an exclusive link after validation.
  Test failure and restart paths whenever these operations change.
- `documentStructure.ts` owns canonical two-stage PDF analysis (`document_structures`).
- `documentSummary.ts` owns PDF materials, tasks, reports and assets.
  `paperAbstract.ts` stores the reader report. `webQa.ts` and `webSummary.ts`
  own live-page history, conversations, summaries and referenced images.

## Backup changes

Update `exportAll`, `importAll` and `backupValidation.ts` together. Export v3.
Validate and normalize v1, v2 and v3 before replacing local data. Preserve
document bytes when available, Markdown resources, historical indexes,
trees, Docling data and live-web records. Default exports redact API keys.
Exclude `abstract_checkpoints`, reading positions and render caches.
Startup and backup import discard obsolete `docling_config` settings.
