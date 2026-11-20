[根目录](../../CLAUDE.md) > [electron](../CLAUDE.md) > **db/**

# electron/db/ — SQLite and Managed Files

## Initialization

`initDb()` in `index.ts` opens `userData/papermind.db`, enables WAL and foreign
keys, then:

1. for a pre-document database, settles interrupted legacy paper-file
   transactions and adds historical columns;
2. recovers or runs the document migration (`documentMigration.ts`);
3. executes `DOCUMENT_SCHEMA`, recovers interrupted document-file
   transactions, and applies the remaining guarded migrations;
4. seeds the default knowledge base and merges eligible historical highlight
   fragments.

Fresh databases are created directly with the document schema and its version
row.

SQLite access is main-process only. APIs are synchronous internally and become
asynchronous to the renderer at the IPC boundary.

## Schema Snapshot

The current application schema has 22 tables:

| Domain | Tables |
|---|---|
| Core | `knowledge_bases`, `documents`, `document_resources`, `conversations`, `messages`, `highlights`, `settings` |
| Versioning and file recovery | `papermind_schema_versions`, `paper_file_transactions` |
| Retrieval | `document_indexes`, `document_trees` |
| Legacy Docling/summary | `document_parses`, `document_assets`, `abstract_checkpoints`, `document_abstracts` |
| Live web records | `web_pages`, `web_qa_sessions`, `web_qa_messages`, `web_summaries`, `web_summary_assets` |
| PDF summary | `document_summary_records`, `document_summary_assets` |

`documents.type` is `pdf`, `docx`, or `markdown`. Rows store a logical
identity (`source_name`, `source_hash`, `source_size`), never a filesystem
path. `document_resources` registers Markdown local images. The
`paper_file_transactions` table keeps its historical name; it holds the commit
markers of the current document-file transactions. `LEGACY_PAPER_SCHEMA`
describes pre-document databases and exists only for migration.

`schema.ts` is authoritative. Count tables from the schema rather than copying
old totals into new documents.

## Implementations

| Module | Responsibility |
|---|---|
| `index.ts` | Connection, core APIs, migrations, export/import orchestration |
| `chatRun.ts` | Message run-state validation and normalization |
| `document.ts` | Document and resource repository; validated metadata updates |
| `documentSchemaMigration.ts` | Reversible SQL preparation, finalization, and rollback of the document domain |
| `documentMigration.ts` | Phase journal coordinating file copies, SQL preparation, verification, and cleanup |
| `legacyPaperRecovery.ts` | One-time recovery of interrupted pre-document paper-file journals |
| `backupValidation.ts` | Runtime validation and v1/v2→v3 normalization before import, including DOCX preflight |
| `docling.ts` | Legacy Docling parse/image repository |
| `documentSummary.ts` | PDF materials/report/task records and assets |
| `paperAbstract.ts` | Compatibility paper-summary record |
| `abstractCheckpoint.ts` | Legacy checkpoint repository |
| `webQa.ts` | Live-web page metadata, sessions, and immutable-source messages |
| `webSummary.ts` | Historical web summaries and referenced image assets |
| `webQaMigration.ts` | Transactional legacy snapshot-history migration |

`index.ts` still contains knowledge-base, chat, highlight, setting, index,
tree, and backup orchestration, plus `requirePdfDocument`, the main-process
gate that restricts indexing, summaries, highlights, parsing, and
conversation document lists to PDF documents. The data layer is only
partially split into repositories.

## Managed Document Consistency

Source bytes live under `userData/documents/<id>/source.pdf`, `source.docx`,
or `source.md`; registered Markdown images live in that directory's
`resources/<resourceId>.<extension>`. The path is derived from the document ID
and type; SQLite stores metadata only.

`../documentFiles.ts` coordinates import, repair, delete, clear, and backup
restore:

1. stage replacements and quarantine originals under
   `.document-file-transactions/`;
2. run an optional staged-byte validation callback;
3. run the SQLite mutation and commit marker in one transaction;
4. finalize files;
5. roll back or recover on the next startup after failure.

This provides recoverability for implemented operations, not a true atomic
transaction spanning SQLite and the filesystem. New file-changing operations
must either use this mechanism or document and test their rollback behavior.

## Migration From The Paper Domain

`documentMigration.ts` moves a pre-document library into the document domain
without changing document IDs:

1. write an atomic journal and copy each `papers/<id>.pdf` into staging;
2. prepare the document tables in one SQL transaction while keeping the old
   tables under private names (`documentSchemaMigration.ts`);
3. move staged directories into `documents/<id>/` and verify every source
   through the managed read path;
4. finalize the schema version, then remove old PDFs and the journal.

Recovery is phase-driven: before the SQL commit it discards staging; after it,
it finishes the remaining phases or rolls the prepared tables back while the
old PDFs still exist. The last verified copy of a source file is never
deleted. `src/tests/documentMigrationRecovery.test.ts` injects a failure at
every phase boundary.

## Backup Contract

`exportAll()` includes:

- knowledge bases, documents of every type and their source bytes;
- registered Markdown resources and their bytes;
- conversations/messages and highlights;
- document indexes and legacy trees;
- legacy Docling records/assets and paper summaries;
- unified summary records/assets;
- live-web page metadata, complete web QA, historical summaries, and referenced summary assets;
- settings.

New exports use backup `version: 3`. Plaintext API keys are removed by
default. `abstract_checkpoints`, render caches, and reading positions are not
exported. Do not say that every database row is included.

`importAll()` validates the full input before destructive writes (IDs, types,
hashes, sizes, source signatures, resource paths, references, the aggregate
byte budget, and DOCX preflight), stages document directories, replaces
supported domain records, and imports repository-owned backups. Version-1
paper backups are normalized to documents with their IDs preserved; the
legacy format is never written.
Legacy `docling_config` rows are discarded during startup and backup import;
Docling authentication is maintained by the official service deployment.

## Serialization and Contracts

- SQLite columns use snake_case; IPC-facing objects use camelCase.
- JSON arrays/objects are stored as TEXT where the schema requires it.
- Source references are normalized for compatibility with old string arrays.
- Renderer-supplied data is untrusted at runtime even when it satisfies a
  TypeScript interface.

For a schema/API change, review:

1. `schema.ts` and migrations;
2. the owning repository or `index.ts`;
3. backup validation/export/import;
4. `src/types/ipcContract.ts`;
5. `electron/ipc.ts` and `electron/preload.ts`;
6. global declarations and `src/tests/setup.ts`;
7. scenario tests using real temporary SQLite/files.
