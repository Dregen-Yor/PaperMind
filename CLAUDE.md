# PaperMind

Start with [repository guidelines](AGENTS.md) and the [user guide](README.md).
Development supports Node `>=24.22.1 <25` and npm `>=10.9.4 <12`.
The reproducible baseline is Node `24.22.1` with npm `10.9.4`.
Run `npm run verify:toolchain`, then `npm ci` and `npm run dev`.

## Architecture navigation

- [Overview and reader contract](docs/architecture/overview.md) covers the
  shared PDF, DOCX and Markdown reader.
  Local document QA, indexing, summaries, highlights and notes are PDF-only.
- [Module map](docs/architecture/modules.md) lists the 8 Pinia stores,
  renderer adapters, 22 tables and complete IPC surface.
- [Data flow](docs/architecture/data-flow.md) traces imports, SAG2 and optional
  JEV, multimodal PDF summaries, live web records, recovery and backups.
- [Configuration](docs/architecture/configuration.md) covers runtime,
  build and provider settings. See [acceptance checks](docs/testing/acceptance.md)
  and [contribution workflow](docs/guides/contributing.md) before delivery.

## Local guides

[Electron](electron/CLAUDE.md) · [SQLite](electron/db/CLAUDE.md) ·
[Application](src/CLAUDE.md) · [Routes](src/router/CLAUDE.md) ·
[Views](src/views/CLAUDE.md) · [Components](src/components/CLAUDE.md) ·
[Stores](src/stores/CLAUDE.md) · [Utilities](src/utils/CLAUDE.md) ·
[Benchmarks](bench/CLAUDE.md)
