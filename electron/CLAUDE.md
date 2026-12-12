# Electron main process and preload

[Project](../CLAUDE.md) · [SQLite and recovery](db/CLAUDE.md) · [IPC reference](../docs/architecture/modules.md)

`main.ts` takes the single-instance lock before declaring the privileged
`papermind-document` scheme. Once Electron is ready, it runs `initDb()`,
installs the protocol handler, registers IPC and creates the sandboxed
window. Keep context isolation and web security enabled and Node integration off.

- **IPC.** Synchronize `ipc.ts` and `preload.ts` with
  [the shared contract](../src/types/ipcContract.ts). `ipcSecurity.ts`
  verifies the application frame. Validate payloads in handlers and repositories.
  Keep `document:*` errors free of native paths and SQL details.
- **Local files.** `documentImport.ts` uses the native picker for import and
  exact-hash repair. Preserve checks in `docxPreflight.ts` and `markdownDocument.ts`.
  `documentProtocol.ts` serves managed sources and registered resources by ID
  with fixed MIME types. Reject path escapes and symlinks.
- **PDF.** Gate PDF-specific operations with `requirePdfDocument` in
  `electron/db/index.ts`. `document:readPdfSource` returns base64 for local
  processing. Desktop Docling access is limited to historical images via
  `docling:readAsset`. The benchmark uses `doclingClient.ts`.
- **Live web.** `webPreview.ts` controls an isolated `WebContentsView`.
  `window.preview` exposes navigation, transient source reads, summary
  preparation and the `preview:state` subscription. Keep candidate image
  ownership in `webSummaryTasks.ts` and persist only images referenced by
  the completed summary. The renderer sends model requests.
