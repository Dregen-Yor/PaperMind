# Unified Local Document Reader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the PDF-only local library core with a recoverable document domain and one reader shell for PDF, DOCX, and Markdown while leaving web preview unchanged.

**Architecture:** Migrate existing paper rows and managed PDFs into document-owned storage without changing their IDs, then expose a typed document IPC/protocol boundary. A capability-driven Vue reader shell hosts format adapters: the existing PDF viewer, safe Markdown rendering, and exact-pinned local DOCX preview.

**Tech Stack:** TypeScript, Vue 3, Pinia, Electron privileged protocols, better-sqlite3, Vitest, Vue Test Utils, PDF.js, markdown-it/KaTeX/DOMPurify, `docx-preview@0.4.1`, `jszip@3.10.1`

**Spec:** `docs/superpowers/specs/2026-11-17-unified-local-document-reader-design.md`

## Global Constraints

- Supported toolchain is exactly Node `24.22.1` and npm `10.9.4`; ordinary installation uses `npm ci`.
- First-release local formats are PDF, DOCX, and Markdown; binary `.doc` is rejected with conversion guidance.
- Web preview, MHTML snapshots, web QA, and web summary behavior remain unchanged.
- The display/import path is local-only and makes no Docling or other document-conversion request.
- Existing PDF IDs and all related product data must survive migration.
- DOCX and Markdown do not gain QA, E-k5, summary, highlight, or note capabilities in this release.
- Source files live under `userData/documents/<id>/`; renderer code never receives an absolute source path.
- PDF maximum is 256 MiB; DOCX maximum is 64 MiB compressed, 10,000 entries, 64 MiB per entry, 512 MiB expanded, ratio 200:1, XML part 32 MiB/250,000 elements/depth 256; Markdown maximum is 16 MiB with 12 MiB per local image and 128 MiB resource total.
- `.docx` rendering uses exact dependencies `docx-preview@0.4.1` and `jszip@3.10.1`; no Word, LibreOffice, Python, compiler, or remote service is introduced.
- Use two-space indentation, single quotes, no semicolons, and trailing commas in multiline TypeScript.
- Preserve unrelated worktree changes; stage explicit paths and write Conventional Commit subjects with Chinese summaries.

## Review Focus

1. A crash after the new database rows commit but before document directories finalize must restart with every original PDF recoverable; Task 3 injects that exact phase failure.
2. A mixed batch containing a valid PDF, a disguised `.doc`, and two same-name/different-byte files must preserve both valid documents and report only the invalid entry; Task 5 owns this test.
3. A route change while DOCX parsing is unresolved must dispose the old adapter and ignore its completion; Task 7 pins stale-generation behavior at the component boundary.
4. Markdown references through `../`, an absolute path, or a symlink must never copy or render data outside the selected file's directory; Task 9 covers all three inputs.
5. DOCX packages containing traversal entries, external relationships, altChunks, DTD/entity XML, or expansion over budget must fail before `docx-preview` runs; Task 11 owns those fixtures.

---

## Planned File Map

### Shared contracts and pure reader logic

- Create `src/types/document.ts`: document records, import results, capabilities, locations, positions, typed errors, IPC DTOs.
- Create `src/utils/documentReader.ts`: reader state reducer, generation guard, capability helpers, position persistence key.
- Create `src/utils/documentValidation.ts`: shared ID/type/name/hash validation without Electron or DOM dependencies.

### Main process and persistence

- Create `electron/db/documentSchemaMigration.ts`: old-schema detection, SQL table rebuilds, persisted JSON normalization.
- Create `electron/db/documentMigration.ts`: filesystem/database phase journal and startup recovery.
- Create `electron/db/document.ts`: document/resource repository.
- Create `electron/documentFiles.ts`: managed path derivation, import/repair/delete transactions.
- Create `electron/documentImport.ts`: native selection, format verification, batch import.
- Create `electron/documentProtocol.ts`: contained source/resource responses and range support.
- Create `electron/docxPreflight.ts`: ZIP central-directory and XML safety inspection.
- Modify `electron/db/schema.ts`, `electron/db/index.ts`, `electron/db/backupValidation.ts`, `electron/ipc.ts`, `electron/preload.ts`, and `electron/main.ts` to use the new domain.

### Renderer and product UI

- Create `src/stores/document.ts`: local document/knowledge-base state and capability-aware operations.
- Create `src/components/document/DocumentReaderShell.vue`: common lifecycle, toolbar, outline/search, extension slots.
- Create `src/components/document/RendererHost.vue`: lazy adapter mount, disposal, and contained errors.
- Create `src/components/document/PdfDocumentRenderer.vue`: adapter over the existing `PdfViewer`.
- Create `src/components/document/MarkdownDocumentRenderer.vue`: safe flow renderer and shared operations.
- Create `src/components/document/DocxDocumentRenderer.vue`: confined local DOCX preview and shared operations.
- Create `src/composables/useDocumentReader.ts`: route generation, state transitions, position persistence.
- Rename `src/views/ReaderView.vue` to `src/views/DocumentReaderView.vue` and retain PDF extension panels through capabilities.
- Modify `src/views/LibraryView.vue`, `src/stores/libraryImport.ts`, `src/stores/libraryWorkspace.ts`, `src/router/index.ts`, and existing PDF/chat stores for document IDs plus PDF-only gates.

### Focused tests

- Create `src/tests/documentContract.test.ts`
- Create `src/tests/documentSchemaMigration.test.ts`
- Create `src/tests/documentMigrationRecovery.test.ts`
- Create `src/tests/documentRepository.test.ts`
- Create `src/tests/documentImport.test.ts`
- Create `src/tests/documentProtocol.test.ts`
- Create `src/tests/documentReaderShell.test.ts`
- Create `src/tests/pdfDocumentRenderer.test.ts`
- Create `src/tests/markdownDocumentImport.test.ts`
- Create `src/tests/markdownDocumentRenderer.test.ts`
- Create `src/tests/docxPreflight.test.ts`
- Create `src/tests/docxDocumentRenderer.test.ts`
- Update existing database, backup, IPC, reader, library import, chat, source-reference, startup, and test-setup suites alongside their owning task.

---

### Task 1: Freeze the shared document and reader contracts

**Files:**
- Create: `src/types/document.ts`
- Create: `src/utils/documentValidation.ts`
- Create: `src/utils/documentReader.ts`
- Create: `src/tests/documentContract.test.ts`

**Interfaces:**
- Consumes: no new interfaces; only platform-neutral TypeScript.
- Produces: `LocalDocument`, `LocalDocumentType`, `DocumentDescriptor`, `DocumentCapabilities`, `DocumentPosition`, `DocumentLocation`, `DocumentSelection`, `DocumentError`, `DocumentImportResult`, `documentPositionKey()`, `reduceDocumentReaderState()`, and `validateDocumentId()`.

- [ ] **Step 1: Write the contract tests**

```ts
import { describe, expect, it } from 'vitest'
import { documentPositionKey, reduceDocumentReaderState } from '../utils/documentReader'
import { validateDocumentId } from '../utils/documentValidation'

it('ignores a READY action from a stale route generation', () => {
  const state = { phase: 'loading' as const, generation: 4 }
  expect(reduceDocumentReaderState(state, { type: 'READY', generation: 3 }))
    .toEqual(state)
})

it('binds saved positions to document identity and source bytes', () => {
  expect(documentPositionKey('doc-1', 'a'.repeat(64)))
    .toBe('document-position:doc-1:' + 'a'.repeat(64))
})

it.each(['', '../doc', 'a/b', 'x'.repeat(201)])('rejects unsafe document id %j', id => {
  expect(() => validateDocumentId(id)).toThrow('文档 ID 无效')
})
```

- [ ] **Step 2: Run the focused test and confirm red**

Run: `npm exec vitest run src/tests/documentContract.test.ts`

Expected: FAIL because the three modules and exports do not exist.

- [ ] **Step 3: Implement the minimal shared contracts and reducer**

```ts
export type LocalDocumentType = 'pdf' | 'docx' | 'markdown'
export type DocumentPosition =
  | { mode: 'page'; page: number; y?: number }
  | { mode: 'flow'; anchor?: string; scrollRatio: number }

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

export interface DocumentError {
  code: DocumentErrorCode
  message: string
  recoverable: boolean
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

export function documentPositionKey(id: string, hash: string) {
  validateDocumentId(id)
  if (!/^[a-f0-9]{64}$/i.test(hash)) throw new Error('文档哈希无效')
  return `document-position:${id}:${hash.toLowerCase()}`
}
```

Define the reducer as a discriminated union. Every async action carries `generation`; return the prior object unchanged when it does not match the state's generation. Tests must cover every error code and assert that the public error shape cannot include absolute paths, stacks, source fragments, or secret configuration.

- [ ] **Step 4: Run contract tests and type checking**

Run: `npm exec vitest run src/tests/documentContract.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Commit the contract**

```bash
git add src/types/document.ts src/utils/documentValidation.ts src/utils/documentReader.ts src/tests/documentContract.test.ts
git commit -m 'feat(document): 定义统一阅读契约'
```

---

### Task 2: Build the deterministic SQL document migration

**Files:**
- Create: `electron/db/documentSchemaMigration.ts`
- Create: `src/tests/documentSchemaMigration.test.ts`
- Modify: `electron/db/schema.ts`
- Modify: `src/utils/sourceRef.ts`
- Modify: `src/types/chat.ts`
- Modify: `src/types/documentSummary.ts`

**Interfaces:**
- Consumes: `LocalDocumentType` and `validateDocumentId()` from Task 1.
- Produces: `CURRENT_DOCUMENT_SCHEMA_VERSION`, `inspectDocumentSchema(db)`, `prepareDocumentSchemaMigration(db)`, `rollbackPreparedDocumentSchemaMigration(db)`, `finalizeDocumentSchemaMigration(db)`, and `normalizeLegacyDocumentReferences(value)`.

- [ ] **Step 1: Create an old-schema fixture and failing migration assertions**

```ts
const db = new Database(':memory:')
db.exec(LEGACY_PAPER_SCHEMA)
db.prepare('INSERT INTO papers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
  'paper-1', 'default', 'Title', '[]', '', 2026, '[]', 'reading',
  'source.pdf', '/old/papers/paper-1.pdf', 'a'.repeat(64), 10,
)
db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)')
  .run('conv-1', 'Chat', '["paper-1"]', 11)
db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  .run('msg-1', 'conv-1', 'assistant', 'answer', '[{"paperId":"paper-1","startPage":1}]', '', 0, '', '', '', 12)

prepareDocumentSchemaMigration(db)

expect(db.prepare('SELECT id, type, source_name FROM documents').get()).toEqual({
  id: 'paper-1', type: 'pdf', source_name: 'source.pdf',
})
expect(JSON.parse(db.prepare('SELECT document_ids FROM conversations').pluck().get() as string))
  .toEqual(['paper-1'])
expect(JSON.parse(db.prepare('SELECT sources FROM messages').pluck().get() as string)[0])
  .toMatchObject({ documentId: 'paper-1' })
```

Add assertions for highlights, indexes, trees, legacy parses/assets, checkpoints, abstracts, and `document_summary_records`/assets. Verify every migrated foreign key points to `documents` and every web table remains byte-for-byte unchanged.

- [ ] **Step 2: Run the migration test and confirm red**

Run: `npm exec vitest run src/tests/documentSchemaMigration.test.ts`

Expected: FAIL because the migration module and new schema are absent.

- [ ] **Step 3: Implement schema inspection and one-transaction table rebuilds**

```ts
export const CURRENT_DOCUMENT_SCHEMA_VERSION = 1

export function prepareDocumentSchemaMigration(db: Database.Database) {
  const state = inspectDocumentSchema(db)
  if (state.phase === 'current' || state.phase === 'prepared') return state
  db.transaction(() => {
    createDocumentTablesAndVersionTable(db)
    copyPaperRows(db)
    rebuildDocumentForeignKeyTables(db)
    normalizePersistedJson(db)
    renameLegacyTablesToPrivateNames(db)
  })()
  return inspectDocumentSchema(db)
}
```

Use explicit column lists for every copy. Parse JSON, validate its shape, replace only known `paperId`/`paperIds` fields, and serialize it again; do not use string replacement. Store the domain version in `papermind_schema_versions(domain, version)`, not SQLite `user_version`. Preparation must leave the document-domain version unchanged while private legacy tables are retained. `finalizeDocumentSchemaMigration()` atomically drops those private tables and advances only the `document-domain` version; `rollbackPreparedDocumentSchemaMigration()` atomically restores the private tables and removes the prepared document tables. Create fresh databases directly with the new schema and version row.

- [ ] **Step 4: Add malformed-data rollback cases**

Add cases where `paper_ids`, message sources, authors, tags, and summary payloads contain invalid JSON. Assert `prepareDocumentSchemaMigration()` throws, no `documents` table remains committed, and all legacy rows are readable. Also test prepared-state idempotence, explicit rollback, and finalization; the document-domain version must advance only after finalization.

- [ ] **Step 5: Run schema and source-reference suites**

Run: `npm exec vitest run src/tests/documentSchemaMigration.test.ts src/tests/sourceRef.test.ts src/tests/chatRunSchema.test.ts src/tests/documentSummaryRepository.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit the SQL migration**

```bash
git add electron/db/documentSchemaMigration.ts electron/db/schema.ts src/types/chat.ts src/types/documentSummary.ts src/utils/sourceRef.ts src/tests/documentSchemaMigration.test.ts src/tests/sourceRef.test.ts src/tests/chatRunSchema.test.ts src/tests/documentSummaryRepository.test.ts
git commit -m 'refactor(db): 建立统一文档数据模型'
```

---

### Task 3: Migrate managed PDF files with phase recovery

**Files:**
- Create: `electron/db/documentMigration.ts`
- Create: `electron/documentFiles.ts`
- Create: `src/tests/documentMigrationRecovery.test.ts`
- Modify: `electron/db/index.ts`
- Modify: `src/tests/databaseRecovery.scenario.test.ts`
- Modify: `src/tests/paperRepair.scenario.test.ts`

**Interfaces:**
- Consumes: the prepare/rollback/finalize schema migration functions from Task 2 and document validation from Task 1.
- Produces: `documentSourcePath(root, descriptor)`, `createDocumentFiles(db, root)`, `migrateLocalDocuments(options)`, and `recoverDocumentMigration(options)`.

- [ ] **Step 1: Write phase-failure recovery tests**

```ts
it.each([
  'after-journal',
  'after-stage-copy',
  'after-db-commit',
  'after-first-directory-rename',
  'after-source-verification',
  'after-schema-finalize',
] as const)('recovers migration failure at %s', phase => {
  seedLegacyPdf('paper-a', originalBytes)
  expect(() => migrateLocalDocuments({ ...environment, failAt: phase })).toThrow('injected')
  recoverDocumentMigration(environment)
  expect(readRecoverableSource('paper-a')).toEqual(originalBytes)
  expectNoUnreferencedTransactionDirectories(environment.userData)
})
```

The `after-db-commit` case must verify that the old PDF is still present before recovery and that restart finishes or rolls back without a missing source.

- [ ] **Step 2: Run recovery tests and confirm red**

Run: `npm exec vitest run src/tests/documentMigrationRecovery.test.ts`

Expected: FAIL because migration/file APIs are absent.

- [ ] **Step 3: Implement logical managed paths and atomic journal writes**

```ts
export function documentSourcePath(root: string, id: string, type: LocalDocumentType) {
  validateDocumentId(id)
  return join(root, id, `source.${type === 'markdown' ? 'md' : type}`)
}

function writeJournal(path: string, journal: DocumentMigrationJournal) {
  const temporary = `${path}.tmp`
  writeFileSync(temporary, JSON.stringify(journal), { mode: 0o600 })
  renameSync(temporary, path)
}
```

Use `lstat`/`realpath` containment checks and refuse symlinks. Copy old PDFs into staging; do not remove the old file until the new source verifies after both database and directory finalization.

- [ ] **Step 4: Integrate migration/recovery at the start of `initDb()`**

```ts
const documentsRoot = join(userData, 'documents')
const legacyPapersRoot = join(userData, 'papers')
recoverDocumentMigration({ db, userData, documentsRoot, legacyPapersRoot })
migrateLocalDocuments({ db, userData, documentsRoot, legacyPapersRoot })
```

Run this before repositories or normal migrations read document rows. `migrateLocalDocuments()` must call `prepareDocumentSchemaMigration()`, mark the journal `db_committed`, finalize directories, verify every source through the managed read path, then call `finalizeDocumentSchemaMigration()` in the last SQL transaction. Only after that may it remove old PDFs and the journal. Recovery after a prepared database must either finish those phases or call `rollbackPreparedDocumentSchemaMigration()` while old PDFs still exist. Keep a PDF-only compatibility façade for current `paperApi` callers until Task 13.

- [ ] **Step 5: Update deletion and repair regression tests**

Assert PDF delete removes the managed document directory only after the SQL delete commits. Assert repair accepts only exact type/hash bytes, does not replace an existing file, and survives an injected SQL failure.

- [ ] **Step 6: Run recovery and repair suites**

Run: `npm exec vitest run src/tests/documentMigrationRecovery.test.ts src/tests/databaseRecovery.scenario.test.ts src/tests/paperRepair.scenario.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit recoverable file migration**

```bash
git add electron/db/documentMigration.ts electron/documentFiles.ts electron/db/index.ts src/tests/documentMigrationRecovery.test.ts src/tests/databaseRecovery.scenario.test.ts src/tests/paperRepair.scenario.test.ts
git commit -m 'refactor(storage): 迁移受管文档文件'
```

---

### Task 4: Version backup and restore around documents

**Files:**
- Modify: `electron/db/index.ts`
- Modify: `electron/db/backupValidation.ts`
- Modify: `src/types/backup.ts` if present; otherwise create `src/types/backup.ts`
- Modify: `src/tests/databaseRecovery.scenario.test.ts`
- Modify: `src/tests/ipcContract.scenario.test.ts`
- Create: `src/tests/documentBackup.test.ts`

**Interfaces:**
- Consumes: document repository/files from Task 3.
- Produces: backup schema version 2, `normalizeBackupToDocuments(input)`, and document/resource export/import shapes.

- [ ] **Step 1: Write legacy-normalization and v2 round-trip tests**

```ts
it('imports a legacy paper backup and exports only document schema v2', () => {
  importAll(legacyBackupWithPdf('paper-1', pdfBytes))
  const exported = exportAll()
  expect(exported.version).toBe(2)
  expect(exported.documents).toEqual([
    expect.objectContaining({ id: 'paper-1', type: 'pdf', sourceName: 'paper.pdf' }),
  ])
  expect(exported).not.toHaveProperty('papers')
})
```

Add a v2 fixture containing Markdown source plus two registered images. Assert export/import preserves hashes and bytes and excludes render caches and reading positions.

- [ ] **Step 2: Run backup tests and confirm red**

Run: `npm exec vitest run src/tests/documentBackup.test.ts`

Expected: FAIL because exports still use papers and no v2 normalizer exists.

- [ ] **Step 3: Implement validation-before-write normalization**

```ts
export function normalizeBackupToDocuments(input: unknown): DocumentBackupV2 {
  const parsed = parseBackupEnvelope(input)
  return parsed.version === 2 ? validateV2(parsed) : migrateLegacyBackup(parsed)
}
```

Validate all document IDs, types, hashes, source bytes, resource paths, foreign references, and aggregate byte limits before clearing existing data. Keep API-key stripping unchanged.

- [ ] **Step 4: Route import through the existing recoverable replacement transaction**

Stage every document directory, commit validated rows in one database transaction, atomically replace the managed root, and restore the previous root/database on either failure path. Extend the existing scenario tests rather than creating a second destructive-restore mechanism.

- [ ] **Step 5: Run backup, recovery, and IPC scenarios**

Run: `npm exec vitest run src/tests/documentBackup.test.ts src/tests/databaseRecovery.scenario.test.ts src/tests/ipcContract.scenario.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit backup v2**

```bash
git add electron/db/index.ts electron/db/backupValidation.ts src/types/backup.ts src/tests/documentBackup.test.ts src/tests/databaseRecovery.scenario.test.ts src/tests/ipcContract.scenario.test.ts
git commit -m 'feat(backup): 支持统一文档备份迁移'
```

---

### Task 5: Expose document repository, native import, repair, and protocol

**Files:**
- Create: `electron/db/document.ts`
- Create: `electron/documentImport.ts`
- Create: `electron/documentProtocol.ts`
- Create: `src/tests/documentRepository.test.ts`
- Create: `src/tests/documentImport.test.ts`
- Create: `src/tests/documentProtocol.test.ts`
- Modify: `src/types/ipcContract.ts`
- Modify: `electron/preload.ts`
- Modify: `electron/ipc.ts`
- Modify: `electron/main.ts`
- Modify: `src/tests/setup.ts`
- Modify: `src/tests/singleInstanceStartup.test.ts`

**Interfaces:**
- Consumes: contracts from Task 1 and managed files from Task 3.
- Produces: `createDocumentRepository(db)`, `createDocumentImporter(deps)`, `serveDocumentRequest()`, and `window.db.document.{list,get,selectAndImport,remove,sourceUrl,repair,openSource,openExternalUrl}`.

- [ ] **Step 1: Write repository and protocol tests**

```ts
it('never serves a resource not registered to the requested document', async () => {
  const response = await serveDocumentRequest(
    new Request('papermind-document://doc-a/resources/resource-b'),
    repository,
    fetchFile,
  )
  expect(response.status).toBe(404)
})

it('supports PDF byte ranges without exposing a filesystem path', async () => {
  const response = await serveDocumentRequest(requestWithRange('bytes=2-5'), repository, fetchFile)
  expect(response.status).toBe(206)
  expect(await response.text()).toBe(sourceText.slice(2, 6))
})
```

- [ ] **Step 2: Write the mixed-batch review-focus test**

```ts
const results = await importer.importSelected([
  fixture('same.pdf', validPdfA),
  fixture('legacy.doc', fakeDocBytes),
  fixture('same.pdf', validPdfB),
])
expect(results.map(result => result.status)).toEqual(['imported', 'error', 'imported'])
expect(repository.list().map(row => row.sourceHash)).toEqual([
  sha256(validPdfB), sha256(validPdfA),
])
expect(results[1].error?.code).toBe('UNSUPPORTED_FORMAT')
```

- [ ] **Step 3: Run repository/import/protocol tests and confirm red**

Run: `npm exec vitest run src/tests/documentRepository.test.ts src/tests/documentImport.test.ts src/tests/documentProtocol.test.ts`

Expected: FAIL because document APIs do not exist.

- [ ] **Step 4: Implement repository validation and batch import**

```ts
export function createDocumentImporter(deps: DocumentImporterDependencies) {
  return {
    async selectAndImport(knowledgeBaseId: string): Promise<DocumentImportResult[]> {
      await deps.requireKnowledgeBase(knowledgeBaseId)
      const paths = await deps.selectFiles()
      const results: DocumentImportResult[] = []
      for (const path of paths) results.push(await importOne(path, knowledgeBaseId, deps))
      return results
    },
  }
}
```

Catch errors per selected path. Validate and hash staged bytes before inserting metadata. Use unique generated IDs, so equal names never collide. Return safe names/codes without absolute paths.

- [ ] **Step 5: Add typed IPC and startup protocol registration**

```ts
document: {
  list: () => invoke('document:list'),
  get: id => invoke('document:get', id),
  selectAndImport: knowledgeBaseId => invoke('document:selectAndImport', knowledgeBaseId),
  remove: id => invoke('document:remove', id),
  sourceUrl: id => invoke('document:sourceUrl', id),
  repair: id => invoke('document:repair', id),
  openSource: id => invoke('document:openSource', id),
  openExternalUrl: url => invoke('document:openExternalUrl', url),
}
```

Register `papermind-document` as privileged before readiness and install its handler after database initialization. `openSource` resolves a document ID to its managed source internally; `openExternalUrl` accepts only normalized `https:` URLs and never accepts file paths or credentials. Update startup tests to assert a losing second instance registers neither protocol nor IPC.

- [ ] **Step 6: Run IPC, startup, and new suites**

Run: `npm exec vitest run src/tests/documentRepository.test.ts src/tests/documentImport.test.ts src/tests/documentProtocol.test.ts src/tests/ipcContract.scenario.test.ts src/tests/singleInstanceStartup.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 7: Commit the main-process document boundary**

```bash
git add electron/db/document.ts electron/documentImport.ts electron/documentProtocol.ts electron/ipc.ts electron/preload.ts electron/main.ts src/types/ipcContract.ts src/tests/documentRepository.test.ts src/tests/documentImport.test.ts src/tests/documentProtocol.test.ts src/tests/ipcContract.scenario.test.ts src/tests/setup.ts src/tests/singleInstanceStartup.test.ts
git commit -m 'feat(document): 提供受控导入与读取接口'
```

---

### Task 6: Move the local library onto the document store

**Files:**
- Create: `src/stores/document.ts`
- Modify: `src/views/LibraryView.vue`
- Modify: `src/stores/libraryImport.ts`
- Modify: `src/stores/libraryWorkspace.ts`
- Modify: `src/stores/chat.ts`
- Modify: `src/stores/visualSummary.ts`
- Modify: `src/tests/libraryImport.test.ts`
- Modify: `src/tests/libraryWorkspace.test.ts`
- Modify: `src/tests/setup.ts`

**Interfaces:**
- Consumes: `window.db.document` from Task 5.
- Produces: `useDocumentStore()`, document cards/type badges, native multi-format import, and `pdfDocuments` capability filter for existing intelligence paths.

- [ ] **Step 1: Write store and library import failures**

```ts
it('shows PDF, DOCX, and Markdown in one knowledge-base list', async () => {
  window.db.document.list.mockResolvedValue([
    document('pdf-1', 'pdf'), document('word-1', 'docx'), document('md-1', 'markdown'),
  ])
  const store = useDocumentStore()
  await store.init()
  expect(store.documents.map(row => row.type)).toEqual(['pdf', 'docx', 'markdown'])
  expect(store.pdfDocuments.map(row => row.id)).toEqual(['pdf-1'])
})

it('keeps successful batch entries when one import result fails', async () => {
  window.db.document.selectAndImport.mockResolvedValue([
    { status: 'imported', document: document('pdf-1', 'pdf') },
    { status: 'error', sourceName: 'bad.doc', error: { code: 'UNSUPPORTED_FORMAT', message: '请转换为 DOCX' } },
  ])
  await importStore.enqueueNative('default')
  expect(documentStore.documents.map(row => row.id)).toContain('pdf-1')
  expect(importStore.items[1].status).toBe('error')
})
```

- [ ] **Step 2: Run library tests and confirm red**

Run: `npm exec vitest run src/tests/libraryImport.test.ts src/tests/libraryWorkspace.test.ts`

Expected: FAIL because the document store and native import path are absent.

- [ ] **Step 3: Implement `useDocumentStore()` and compatibility selectors**

```ts
const documents = ref<LocalDocument[]>([])
const pdfDocuments = computed(() => documents.value.filter(document => document.type === 'pdf'))

async function init() {
  if (loaded.value) return
  knowledgeBases.value = await window.db.kb.list()
  documents.value = await window.db.document.list()
  loaded.value = true
}
```

Make remove/update methods call the document API. Update existing PDF intelligence callers to consume `pdfDocuments` and reject non-PDF IDs before starting work.

- [ ] **Step 4: Update the library UI and import queue**

Change the upload action to “导入文档”, show filters for PDF/DOCX/Markdown, render the correct format badge, and use `selectAndImport`. Preserve knowledge-base selection, duplicate messaging, progress, search, sorting, move, delete, and undo behavior.

- [ ] **Step 5: Run library, chat, and type suites**

Run: `npm exec vitest run src/tests/libraryImport.test.ts src/tests/libraryWorkspace.test.ts src/tests/chat.store.test.ts src/tests/visualSummary.store.test.ts && npm run typecheck`

Expected: PASS. Non-PDF selections must not enter current indexing or summary calls.

- [ ] **Step 6: Commit the unified local library**

```bash
git add src/stores/document.ts src/views/LibraryView.vue src/stores/libraryImport.ts src/stores/libraryWorkspace.ts src/stores/chat.ts src/stores/visualSummary.ts src/tests/libraryImport.test.ts src/tests/libraryWorkspace.test.ts src/tests/setup.ts
git commit -m 'feat(library): 统一管理本地文档'
```

---

### Task 7: Implement the capability-driven reader shell

**Files:**
- Create: `src/components/document/DocumentReaderShell.vue`
- Create: `src/components/document/RendererHost.vue`
- Create: `src/composables/useDocumentReader.ts`
- Create: `src/tests/documentReaderShell.test.ts`

**Interfaces:**
- Consumes: reader contracts/reducer from Task 1 and document descriptors from Task 5.
- Produces: shell props/slots, `DocumentRendererExpose`, `createDocumentRendererRegistry()`, and route-generation orchestration.

- [ ] **Step 1: Write shell capability and stale-generation tests**

```ts
it('renders only controls declared by the active renderer', async () => {
  const wrapper = mount(DocumentReaderShell, { props: { document: docxDescriptor, adapter: docxAdapter } })
  await flushPromises()
  expect(wrapper.find('[data-action="search"]').exists()).toBe(true)
  expect(wrapper.find('[data-action="zoom-in"]').exists()).toBe(false)
  expect(wrapper.find('[data-slot="qa"]').exists()).toBe(false)
})

it('disposes and ignores a DOCX adapter resolved after the route changes', async () => {
  const first = deferred<void>()
  const firstAdapter = fakeAdapter({ load: () => first.promise })
  const wrapper = mountHarness('docx-a', firstAdapter)
  await wrapper.setProps({ documentId: 'pdf-b', adapter: secondAdapter })
  first.resolve()
  await flushPromises()
  expect(firstAdapter.dispose).toHaveBeenCalledOnce()
  expect(wrapper.text()).toContain('PDF B')
  expect(wrapper.text()).not.toContain('DOCX A')
})
```

- [ ] **Step 2: Run the shell test and confirm red**

Run: `npm exec vitest run src/tests/documentReaderShell.test.ts`

Expected: FAIL because shell/registry/composable are absent.

- [ ] **Step 3: Implement registry, controller, and shell states**

```ts
export function createDocumentRendererRegistry(entries: RendererRegistration[]) {
  const registry = new Map<LocalDocumentType, RendererRegistration>()
  for (const entry of entries) {
    if (registry.has(entry.type)) throw new Error(`重复文档 renderer：${entry.type}`)
    registry.set(entry.type, entry)
  }
  return { resolve: (type: LocalDocumentType) => registry.get(type) ?? failUnsupported(type) }
}
```

Use the Task 1 reducer for `idle/loading/ready/reloading/error`. Load by monotonically increasing generation and dispose the previous adapter before mounting the next. Persist positions only when the descriptor ID/hash still matches.

- [ ] **Step 4: Implement toolbar, outline/search, typed error cards, and slots**

Expose named slots `qa`, `summary`, and `notes`, mounted only when both the adapter capability and a slot are present. Map each `DocumentErrorCode` to its approved action without displaying stack/path/content.

- [ ] **Step 5: Run shell tests and accessibility assertions**

Run: `npm exec vitest run src/tests/documentReaderShell.test.ts && npm run typecheck`

Expected: PASS, including keyboard focus for toolbar, search results, retry, repair, and mobile pane switches.

- [ ] **Step 6: Commit the reader shell**

```bash
git add src/components/document/DocumentReaderShell.vue src/components/document/RendererHost.vue src/composables/useDocumentReader.ts src/tests/documentReaderShell.test.ts
git commit -m 'feat(reader): 建立统一文档阅读框架'
```

---

### Task 8: Wrap PDF and move the existing reader route

**Files:**
- Create: `src/components/document/PdfDocumentRenderer.vue`
- Create: `src/tests/pdfDocumentRenderer.test.ts`
- Rename: `src/views/ReaderView.vue` -> `src/views/DocumentReaderView.vue`
- Modify: `src/router/index.ts`
- Modify: `src/components/PdfViewer.vue`
- Modify: `src/tests/reader.view.test.ts`
- Modify: `src/tests/pdfViewer.highlights.test.ts`
- Modify: `src/tests/pdfEvidence.test.ts`

**Interfaces:**
- Consumes: shell/adapter boundary from Task 7 and document store from Task 6.
- Produces: a PDF adapter exposing current outline/search/selection/page position and PDF extension slots on `/library/:documentId`.

- [ ] **Step 1: Write PDF adapter translation tests**

```ts
it('translates shared page navigation into PdfViewer operations', async () => {
  const wrapper = mount(PdfDocumentRenderer, { props: { source: pdfDescriptor } })
  await wrapper.vm.navigate({ position: { mode: 'page', page: 6, y: 0.25 } })
  expect(pdfViewer.scrollToPage).toHaveBeenCalledWith(6, 0.25)
  expect(wrapper.vm.capabilities).toMatchObject({ paginated: true, zoom: true, qa: true })
})
```

Add route tests for a missing source, exact-hash repair, cross-PDF citation navigation, selected-text chat context, highlight restoration, and unchanged chat/summary/note tabs.

- [ ] **Step 2: Run PDF/reader tests and confirm red**

Run: `npm exec vitest run src/tests/pdfDocumentRenderer.test.ts src/tests/reader.view.test.ts src/tests/pdfViewer.highlights.test.ts src/tests/pdfEvidence.test.ts`

Expected: FAIL because the adapter and renamed view are absent.

- [ ] **Step 3: Expose narrow operations from `PdfViewer` and implement the adapter**

```ts
defineExpose({
  search,
  getOutline,
  getPosition,
  restorePosition,
  getSelection,
  navigate,
})
```

Keep PDF.js rendering, highlight layers, page caching, and evidence scrolling inside `PdfViewer`; the adapter only translates shared contracts.

- [ ] **Step 4: Mount the existing PDF right pane through shell slots**

Move route/loading/error ownership into `DocumentReaderView`. Supply current `ChatPanel`, `PaperAbstractPanel`, and `NotesPanel` through shell slots only for the PDF adapter. Preserve current route path and source query compatibility while normalizing names to document IDs internally.

- [ ] **Step 5: Run all PDF parity and route tests**

Run: `npm exec vitest run src/tests/pdfDocumentRenderer.test.ts src/tests/reader.view.test.ts src/tests/pdfViewer.highlights.test.ts src/tests/pdfEvidence.test.ts src/tests/chatPanel.sources.test.ts && npm run typecheck`

Expected: PASS with no changed PDF-visible behavior.

- [ ] **Step 6: Commit PDF parity through the shell**

```bash
git add src/components/document/PdfDocumentRenderer.vue src/components/PdfViewer.vue src/views/ReaderView.vue src/views/DocumentReaderView.vue src/router/index.ts src/tests/pdfDocumentRenderer.test.ts src/tests/reader.view.test.ts src/tests/pdfViewer.highlights.test.ts src/tests/pdfEvidence.test.ts
git commit -m 'refactor(reader): 接入 PDF 阅读适配器'
```

---

### Task 9: Import and contain Markdown resources

**Files:**
- Create: `electron/markdownDocument.ts`
- Create: `src/tests/markdownDocumentImport.test.ts`
- Modify: `electron/documentImport.ts`
- Modify: `electron/db/document.ts`
- Modify: `electron/documentProtocol.ts`
- Modify: `src/tests/documentImport.test.ts`
- Modify: `src/tests/documentProtocol.test.ts`

**Interfaces:**
- Consumes: importer/repository/protocol from Task 5.
- Produces: `inspectMarkdownSource(path)`, `collectMarkdownResources(path)`, and rewritten registered resource URLs.

- [ ] **Step 1: Write Markdown containment tests**

```ts
it.each([
  '../outside.png',
  absoluteOutsidePath,
  'images/link-to-outside.png',
])('refuses Markdown resource escape %s', async reference => {
  const source = markdownFixture(`![x](${reference})`)
  if (reference.includes('link-to')) createOutsideSymlink(source.root, reference)
  const result = await inspectMarkdownSource(source.path)
  expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'RESOURCE_OUTSIDE_ROOT' }))
  expect(result.resources).toHaveLength(0)
})
```

Add cases for valid nested PNG/JPEG/WebP/GIF, encoded traversal, duplicate references, 12 MiB image limit, 128 MiB aggregate limit, invalid UTF-8, NUL, active SVG, `file:`, `javascript:`, and HTTPS passthrough.

- [ ] **Step 2: Run Markdown import tests and confirm red**

Run: `npm exec vitest run src/tests/markdownDocumentImport.test.ts`

Expected: FAIL because the Markdown inspector is absent.

- [ ] **Step 3: Implement a token-based reference collector and safe copier**

```ts
export async function collectMarkdownResources(sourcePath: string) {
  const root = realpathSync(dirname(sourcePath))
  const references = extractMarkdownImageDestinations(readUtf8(sourcePath))
  return references.map(reference => validateContainedRegularImage(root, reference))
}
```

Use the Markdown parser token stream rather than a regex over source text. Do not follow symlinks. Register each copied resource by content hash and logical path, then rewrite only the parsed image destination to its protocol URL.

- [ ] **Step 4: Integrate Markdown resource transactions**

Stage source and all accepted resources under one document transaction. Insert metadata and resource rows in the same SQL callback. If any required copy/insert fails, remove staging and leave no document row; warnings for optional invalid images do not fail readable text.

- [ ] **Step 5: Run Markdown/import/protocol suites**

Run: `npm exec vitest run src/tests/markdownDocumentImport.test.ts src/tests/documentImport.test.ts src/tests/documentProtocol.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit safe Markdown import**

```bash
git add electron/markdownDocument.ts electron/documentImport.ts electron/db/document.ts electron/documentProtocol.ts src/tests/markdownDocumentImport.test.ts src/tests/documentImport.test.ts src/tests/documentProtocol.test.ts
git commit -m 'feat(markdown): 安全导入本地文档资源'
```

---

### Task 10: Add the Markdown reader adapter

**Files:**
- Create: `src/components/document/MarkdownDocumentRenderer.vue`
- Create: `src/utils/documentMarkdown.ts`
- Create: `src/tests/markdownDocumentRenderer.test.ts`
- Modify: `src/utils/markdownParser.ts`
- Modify: `src/utils/markdown.ts`
- Modify: `src/styles/markdown.css`
- Modify: `src/components/document/RendererHost.vue`

**Interfaces:**
- Consumes: registered resource URLs from Task 9 and adapter contract from Task 7.
- Produces: Markdown outline/search/selection/flow-position operations and typography settings.

- [ ] **Step 1: Write rendering and operation tests**

```ts
it('renders headings, KaTeX, tables, code, and registered images without raw HTML', async () => {
  const wrapper = mount(MarkdownDocumentRenderer, { props: { source: markdownDescriptor } })
  await flushPromises()
  expect(wrapper.find('h1[data-document-anchor]').text()).toBe('Heading')
  expect(wrapper.find('.katex').exists()).toBe(true)
  expect(wrapper.find('script').exists()).toBe(false)
  expect(wrapper.find('img').attributes('src')).toMatch(/^papermind-document:/)
})

it('restores an anchor position before falling back to scroll ratio', async () => {
  await wrapper.vm.restorePosition({ mode: 'flow', anchor: 'heading-2', scrollRatio: 0.7 })
  expect(scrollToAnchor).toHaveBeenCalledWith('heading-2')
})
```

- [ ] **Step 2: Run the Markdown renderer test and confirm red**

Run: `npm exec vitest run src/tests/markdownDocumentRenderer.test.ts`

Expected: FAIL because the adapter is absent.

- [ ] **Step 3: Implement stable anchors, plain-text index, and safe link/image policy**

```ts
export function buildMarkdownDocumentModel(source: string, resources: ResourceMap) {
  const tokens = parser.parse(source, {})
  const outline = assignStableHeadingAnchors(tokens)
  const html = sanitizeDocumentMarkdown(renderTokens(tokens, resources))
  return { html, outline, searchIndex: buildTextIndex(tokens) }
}
```

Keep raw HTML disabled. Intercept links and route validated HTTPS URLs through the existing external-open boundary. Render an explicit missing-resource placeholder while leaving surrounding text readable.

- [ ] **Step 4: Register the adapter and implement shared operations**

Expose outline, case-insensitive search with snippets, selection text/location, anchor navigation, flow position, font scale, and content width. Revoke object URLs and observers in `dispose()`.

- [ ] **Step 5: Run Markdown, shared Markdown, and shell suites**

Run: `npm exec vitest run src/tests/markdownDocumentRenderer.test.ts src/tests/markdownContent.test.ts src/tests/markdown.test.ts src/tests/documentReaderShell.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit the Markdown renderer**

```bash
git add src/components/document/MarkdownDocumentRenderer.vue src/utils/documentMarkdown.ts src/utils/markdownParser.ts src/utils/markdown.ts src/styles/markdown.css src/components/document/RendererHost.vue src/tests/markdownDocumentRenderer.test.ts
git commit -m 'feat(reader): 渲染受管 Markdown 文档'
```

---

### Task 11: Pin DOCX dependencies and reject unsafe packages

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Create: `electron/docxPreflight.ts`
- Create: `src/tests/docxPreflight.test.ts`
- Modify: `electron/documentImport.ts`
- Modify: `scripts/lib/install-contract.mjs`
- Modify: `scripts/tests/install-contract.test.mjs`

**Interfaces:**
- Consumes: import error types from Task 1.
- Produces: `preflightDocx(bytes): Promise<DocxPreflightResult>` and exact locked DOCX dependencies.

- [ ] **Step 1: Write malicious and boundary DOCX fixtures**

```ts
it.each([
  ['traversal', zip({ '../escape.xml': '<x/>' }), 'CORRUPT_DOCUMENT'],
  ['external relationship', docxWithRelationship('TargetMode="External"'), 'CORRUPT_DOCUMENT'],
  ['altChunk', docxWithPart('word/afchunk.html', '<script>bad()</script>'), 'CORRUPT_DOCUMENT'],
  ['DTD entity', docxWithDocument('<!DOCTYPE x [<!ENTITY y "z">]><x>&y;</x>'), 'CORRUPT_DOCUMENT'],
])('rejects %s before rendering', async (_name, bytes, code) => {
  await expect(preflightDocx(bytes)).rejects.toMatchObject({ code })
})
```

Add exact boundary cases for compressed bytes, entries, per-entry size, total expanded size, ratio, XML part size, element count, depth, encryption, CRC failure, missing `[Content_Types].xml`, and missing `word/document.xml`.

- [ ] **Step 2: Run DOCX preflight tests and confirm red**

Run: `npm exec vitest run src/tests/docxPreflight.test.ts`

Expected: FAIL because preflight and dependencies are absent.

- [ ] **Step 3: Add exact dependencies with the locked npm toolchain**

Run: `npm install --save-exact docx-preview@0.4.1 jszip@3.10.1`

After npm rewrites the lockfile, restore `"gypfile": false` in the `node_modules/better-sqlite3` lock entry. Run `npm run verify:manifest`; it must fail if that prebuilt-only metadata is absent.

- [ ] **Step 4: Implement ZIP central-directory preflight before JSZip extraction**

```ts
export async function preflightDocx(bytes: Uint8Array): Promise<DocxPreflightResult> {
  enforceCompressedSourceLimit(bytes)
  const directory = inspectZipCentralDirectory(bytes)
  enforceEntryBudgets(directory)
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  await inspectRequiredXmlParts(zip)
  rejectExternalRelationshipsAndAltChunks(zip)
  return { warnings: [], partNames: directory.map(entry => entry.name) }
}
```

Parse central-directory size fields without inflating entries first. Normalize names as POSIX package paths and reject absolute, backslash, drive-letter, NUL, empty-segment, and `..` paths. Scan XML without expanding entities; reject DTD/entity declarations before counting elements/depth.

- [ ] **Step 5: Integrate preflight into DOCX import and install contracts**

Call `preflightDocx` on staged bytes before creating a document row. Extend install-contract fixtures to assert both dependencies are exact, integrity-locked, registry-neutral, and do not add native build scripts.

- [ ] **Step 6: Run clean install and focused suites**

Run: `npm ci && npm exec vitest run src/tests/docxPreflight.test.ts src/tests/documentImport.test.ts && npm run verify:install`

Expected: PASS; `npm ci` does not invoke a compiler or `node-gyp`.

- [ ] **Step 7: Commit DOCX dependencies and preflight**

```bash
git add package.json package-lock.json electron/docxPreflight.ts electron/documentImport.ts src/tests/docxPreflight.test.ts scripts/lib/install-contract.mjs scripts/tests/install-contract.test.mjs
git commit -m 'feat(docx): 校验本地 Word 文档包'
```

---

### Task 12: Render DOCX in a confined adapter

**Files:**
- Create: `src/components/document/DocxDocumentRenderer.vue`
- Create: `src/utils/docxRenderPolicy.ts`
- Create: `src/tests/docxDocumentRenderer.test.ts`
- Modify: `src/components/document/RendererHost.vue`
- Modify: `src/tests/documentReaderShell.test.ts`

**Interfaces:**
- Consumes: preflighted source URL from Task 11 and adapter contract from Task 7.
- Produces: best-effort DOCX rendering plus outline/search/selection/flow-position operations.

- [ ] **Step 1: Write detached-render and sanitization tests**

```ts
it('sanitizes detached DOCX output before attaching it to the shadow root', async () => {
  renderAsyncMock.mockImplementation(async (_bytes, container) => {
    container.innerHTML = '<style>.x{background:url(https://evil.test/x)}</style><a href="javascript:bad()" onclick="bad()">x</a><h1>Title</h1>'
  })
  const wrapper = mount(DocxDocumentRenderer, { props: { source: docxDescriptor } })
  await flushPromises()
  const html = shadowHtml(wrapper)
  expect(html).not.toMatch(/evil\.test|javascript:|onclick/)
  expect(html).toContain('<h1')
})

it('calls docx-preview only with active-content options disabled', async () => {
  mount(DocxDocumentRenderer, { props: { source: docxDescriptor } })
  await flushPromises()
  expect(renderAsyncMock).toHaveBeenCalledWith(expect.any(Uint8Array), expect.anything(), expect.anything(),
    expect.objectContaining({ renderAltChunks: false, renderComments: false }))
})
```

Add fixtures for headers, footers, footnotes, endnotes, tables, images, lists, manual page breaks, unsupported fields, broken images, unsafe hyperlinks, and disposal while loading.

- [ ] **Step 2: Run DOCX renderer tests and confirm red**

Run: `npm exec vitest run src/tests/docxDocumentRenderer.test.ts`

Expected: FAIL because the renderer and policy do not exist.

- [ ] **Step 3: Implement detached rendering and activation policy**

```ts
const detached = document.createElement('div')
await renderAsync(bytes, detached, detached, {
  renderAltChunks: false,
  renderComments: false,
  renderChanges: false,
  useBase64URL: false,
})
const safe = sanitizeDocxTree(detached)
shadowRoot.replaceChildren(...safe.nodes)
```

Strip active elements/attributes, unapproved schemes, external CSS URLs, and global selectors before insertion. Scope retained style selectors to the renderer root. Intercept links and delegate only validated HTTPS opening to the main-process boundary. Track and revoke every object URL.

- [ ] **Step 4: Implement outline, search, selection, position, and typography**

Derive anchors from rendered headings after sanitization. Build a normalized text-node index with result snippets and DOM ranges. Save anchor plus scroll ratio; prefer a surviving anchor on restore. Return selection as plain text plus flow location.

- [ ] **Step 5: Register DOCX and test stale route completion**

Add the adapter to `RendererHost`. Re-run the Task 7 review-focus test using the real component with a deferred `renderAsync`, confirming disposal and route generation suppress late DOM insertion.

- [ ] **Step 6: Run DOCX, shell, security, and type suites**

Run: `npm exec vitest run src/tests/docxDocumentRenderer.test.ts src/tests/docxPreflight.test.ts src/tests/documentReaderShell.test.ts && node --test scripts/tests/runtime-security.test.mjs && npm run typecheck`

Expected: PASS.

- [ ] **Step 7: Commit the DOCX renderer**

```bash
git add src/components/document/DocxDocumentRenderer.vue src/utils/docxRenderPolicy.ts src/components/document/RendererHost.vue src/tests/docxDocumentRenderer.test.ts src/tests/documentReaderShell.test.ts
git commit -m 'feat(reader): 本地渲染 DOCX 文档'
```

---

### Task 13: Enforce PDF-only intelligence and remove obsolete paper boundaries

**Files:**
- Modify: `electron/ipc.ts`
- Modify: `electron/db/index.ts`
- Modify: `electron/docling.ts`
- Modify: `electron/summaryParsing.ts`
- Modify: `src/stores/chat.ts`
- Modify: `src/stores/visualSummary.ts`
- Modify: `src/types/ipcContract.ts`
- Modify: `electron/preload.ts`
- Modify: all direct `paperApi`, `usePaperStore`, `paperId`, and `paperIds` callers found by `rg`
- Delete: `electron/paperProtocol.ts` after its final caller moves to `documentProtocol.ts`
- Delete: `electron/db/paperFileTransactions.ts` after recovery coverage moves to document files
- Delete: `src/stores/paper.ts` after all callers use `document.ts`
- Delete: `src/types/paper.ts` after `KnowledgeBase` and local-document contracts move to `document.ts`
- Rename: `src/tests/paper.store.test.ts` -> `src/tests/document.store.test.ts`
- Modify: affected tests under `src/tests/`

**Interfaces:**
- Consumes: completed document domain and all three renderers.
- Produces: one local-document API, no runtime paper storage boundary, and main-process PDF capability enforcement.

- [ ] **Step 1: Write direct-call capability rejection tests**

```ts
it.each(['docx', 'markdown'] as const)('rejects %s IDs at every PDF intelligence boundary', async type => {
  const document = seedDocument(type)
  await expect(callIndex(document.id)).rejects.toThrow('仅 PDF 支持索引')
  await expect(callSummary(document.id)).rejects.toThrow('仅 PDF 支持摘要')
  await expect(callHighlight(document.id)).rejects.toThrow('仅 PDF 支持高亮')
  await expect(callDocling(document.id)).rejects.toThrow('仅 PDF 支持解析')
})
```

Exercise IPC handlers directly so hiding UI buttons cannot satisfy the test.

- [ ] **Step 2: Run capability tests and confirm red**

Run: `npm exec vitest run src/tests/ipcContract.scenario.test.ts src/tests/doclingFacade.test.ts src/tests/parsedSummary.integration.test.ts`

Expected: FAIL because compatibility handlers accept any existing ID or still expose paper names.

- [ ] **Step 3: Gate PDF-only operations in the main process**

```ts
function requirePdfDocument(id: string) {
  const document = documentRepository.get(id)
  if (!document || document.type !== 'pdf') throw new Error('仅 PDF 文档支持此功能')
  return document
}
```

Call this inside index, tree, highlight, summary, Docling, checkpoint, and abstract handlers before reading source bytes or mutating data.

- [ ] **Step 4: Rename remaining public contracts and remove compatibility modules**

Use `rg -n "paperApi|usePaperStore|paperContentUrl|paperFileTransactions|paperIds|paperId|from './types/paper'|from '../types/paper'" electron src --glob '!**/*.test.*'` to enumerate every caller. Replace storage/domain names with document equivalents; retain “paper” only in user-visible PDF-specific concepts and compatibility parsing for old backups. Move `KnowledgeBase` to the shared document type module, rename the store test, and delete a compatibility module or type only after `rg` shows no runtime caller.

- [ ] **Step 5: Run the entire product suite before documentation changes**

Run: `npm test && npm run typecheck && npm run build:source`

Expected: PASS. Record the exact Vitest/script-test totals in the eventual PR description, not in source comments.

- [ ] **Step 6: Commit boundary cleanup**

```bash
git status --short
git diff --name-only
git add -p -- electron src
git diff --cached --check
git diff --cached
git commit -m 'refactor(document): 移除旧论文存储边界'
```

---

### Task 14: Update architecture, agent guidance, and final verification

**Files:**
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `CLAUDE.md`
- Modify: relevant nested `CLAUDE.md` files under `electron/`, `electron/db/`, `src/`, `src/components/`, `src/stores/`, `src/views/`, and `src/router/`
- Modify: `docs/architecture/overview.md`
- Modify: `docs/architecture/data-flow.md`
- Modify: `docs/architecture/modules.md`
- Modify: `docs/architecture/configuration.md` only to distinguish existing Docling summary from local display parsing
- Modify: `scripts/tests/install-docs.test.mjs`
- Create: `scripts/tests/document-architecture.test.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: final implementation from Tasks 1-13.
- Produces: accurate user/agent architecture text and repository-level contract tests.

- [ ] **Step 1: Write failing documentation contract tests**

```js
test('local PDF DOCX and Markdown share one reader without Docling display parsing', () => {
  const overview = readFileSync('docs/architecture/overview.md', 'utf8')
  assert.match(overview, /DocumentReaderShell/)
  assert.match(overview, /PDF.*DOCX.*Markdown/s)
  assert.match(overview, /WebPreviewView.*保持|unchanged/s)
  assert.match(overview, /显示解析.*不.*Docling|display parsing.*no Docling/i)
})

test('obsolete paper storage modules and tables are absent', () => {
  assert.equal(existsSync('electron/paperProtocol.ts'), false)
  assert.doesNotMatch(readFileSync('electron/db/schema.ts', 'utf8'), /CREATE TABLE IF NOT EXISTS papers\b/)
})
```

- [ ] **Step 2: Run docs tests and confirm red**

Run: `node --test scripts/tests/install-docs.test.mjs scripts/tests/document-architecture.test.mjs`

Expected: FAIL because documentation still describes a PDF-only paper library.

- [ ] **Step 3: Update documentation to actual behavior**

Document supported formats, `.doc` rejection, managed copies, common reader functions, DOCX fidelity limits, Markdown resource rules, PDF-only intelligence capabilities, web separation, migration/backup compatibility, and local-only display parsing. Do not claim DOCX/Markdown QA, highlighting, notes, or summaries.

- [ ] **Step 4: Run documentation and architecture tests**

Run: `node --test scripts/tests/install-docs.test.mjs scripts/tests/document-architecture.test.mjs scripts/tests/docling-production-config.test.mjs`

Expected: PASS.

- [ ] **Step 5: Perform a clean reproducible install**

Run: `npm ci`

Expected: exact Node/npm gate passes; Electron, better-sqlite3, Sharp, `docx-preview`, and JSZip install without a compiler; `npm run verify:install` passes; no manifest/lock/.npmrc drift occurs.

- [ ] **Step 6: Run full verification**

Run: `npm run verify:install && npm test && npm run typecheck && npm run build:source`

Expected: all tests and builds pass; the only permitted skip is the existing environment-dependent `desktop-file-validate` check when the binary is unavailable.

- [ ] **Step 7: Build and inspect the native installer**

Run: `CSC_IDENTITY_AUTO_DISCOVERY=false npm run build -- --publish never`

Expected: electron-builder completes for the current native platform; afterPack validates Electron/SQLite/Sharp; the packaged application contains the DOCX/Markdown renderer chunks and exact JS dependencies. Unsigned-platform warnings are allowed; runtime/native/ASAR failures are not.

- [ ] **Step 8: Inspect the complete branch diff and commit docs**

```bash
git diff --check
git status --short
git diff --stat upstream/main...HEAD
git diff upstream/main...HEAD
git add README.md AGENTS.md CLAUDE.md electron/CLAUDE.md electron/db/CLAUDE.md src/CLAUDE.md src/components/CLAUDE.md src/stores/CLAUDE.md src/views/CLAUDE.md src/router/CLAUDE.md docs/architecture/overview.md docs/architecture/data-flow.md docs/architecture/modules.md docs/architecture/configuration.md scripts/tests/document-architecture.test.mjs scripts/tests/install-docs.test.mjs package.json
git commit -m 'docs(architecture): 记录统一文档阅读链路'
```

Expected: the final commit contains only documentation and its contract-test wiring; all implementation commits are already atomic.

---

## Final Delivery Gate

- [ ] Fetch the current upstream target and inspect `git log --oneline upstream/main..HEAD` plus `git diff upstream/main...HEAD`.
- [ ] If upstream moved, merge `upstream/main`, resolve conflicts without weakening migrations or security checks, and rerun `npm run verify:install && npm test && npm run typecheck && npm run build:source`.
- [ ] Use the requesting-code-review skill for a whole-branch review focused on migration recovery, protocol containment, capability enforcement, and DOCX/Markdown active-content boundaries.
- [ ] Address verified findings on the same branch, rerun affected focused tests, then rerun the full verification gate.
- [ ] Do not commit, push, open a PR, merge, or delete branches unless the user has authorized that delivery action for the completed implementation.
