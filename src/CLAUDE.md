# Vue renderer and shared modules

[Project](../CLAUDE.md) · [Architecture](../docs/architecture/overview.md)

`main.ts` installs Pinia, Element Plus and Vue Router. `App.vue` initializes
the document and chat stores and hosts the navigation shell.

- [Router](router/CLAUDE.md) and [views](views/CLAUDE.md) own navigation and screen composition.
- [Components](components/CLAUDE.md) implement the reader and reusable panels.
  `composables/useDocumentReader.ts` manages adapter lifetimes and positions.
- [Eight Pinia stores](stores/CLAUDE.md) own library, conversation and PDF
  state. Live web history, QA and summaries use `useWebPageHistory.ts`,
  `useWebQa.ts` and `useWebSummary.ts` in `composables/`.
- Electron and the benchmark also import `types/` and selected
  [utilities](utils/CLAUDE.md). Check all consumers before adding browser
  globals or Node dependencies.

For IPC changes, align `types/ipcContract.ts`, `types/db.d.ts` (`window.db`),
`types/webPreview.d.ts` (`window.preview`), the [main process and preload](../electron/CLAUDE.md)
and `tests/setup.ts`. Add direct handler coverage in
[IPC scenarios](tests/ipcContract.scenario.test.ts) for PDF-only operations.
