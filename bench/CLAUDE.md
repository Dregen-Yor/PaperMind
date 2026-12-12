[根目录](../CLAUDE.md) > **bench/**

# bench/ — Evaluation Project

`bench/` is an ESM Node/tsx evaluation project. It is not part of the Electron
runtime and does not open the product SQLite database. It may import pure
production modules from `src/utils/` so product and evaluation behavior can
share contracts.

## Entry Points

| Entry | Responsibility |
|---|---|
| `bench/src/cli.ts` | General QA/summary evaluation CLI |
| `bench/src/productCli.ts` | Historical E-k5 and Docling evaluation |
| `bench/src/treeInspectCli.ts` | Legacy semantic-tree inspection |
| `bench/src/report.ts` | Markdown reports and comparisons |

Run through root scripts:

```bash
npm run bench -- --task qa --dataset smoke --limit 5
npm run bench:product -- --help
npm run bench:trees -- --config semantic-tree --dataset qasper --limit 5
```

Set LLM credentials and endpoints with the documented `BENCH_*` variables.
For Docling, choose offline `--docling-json` or explicitly request conversion
with `--docling-official`. The latter uses [project settings](../config/docling-service.json)
and accepts no service credentials or endpoint overrides. Keep secrets out
of configs and result artifacts.

## Structure

| Path | Responsibility |
|---|---|
| `bench/src/datasets/` | QASPER and smoke adapters |
| `bench/src/runner/product.ts` | Historical E-k5/Docling runner |
| `bench/src/runner/qa.ts` | Shared staged retrieval/generation runner |
| `bench/src/runner/fullContextQa.ts` | Full-context reference |
| `bench/src/runner/traditionalRagQa.ts` | Traditional RAG baselines |
| `bench/src/runner/hybridRerankQa.ts` | Hybrid rerank baseline |
| `bench/src/runner/longSectionQa.ts` | Long-section baseline |
| `bench/src/runner/semanticTreeQa.ts` | Historical semantic-tree experiment |
| `bench/src/metrics/` | Retrieval, answer, judge, ROUGE, and aggregation metrics |
| `bench/src/speed/` | Query-timeline and latency contracts |
| `bench/src/scoring/` | Reproducible Q comparisons and reports |
| `bench/src/streaming/` | Benchmark-specific OpenAI/Ollama stream parsers |
| `bench/src/traditionalRag/` | Baseline chunking and retrieval primitives |
| `bench/configs/` | Versioned experiment configurations |
| `bench/src/tests/` | Benchmark Vitest suites collected by root `npm test` |

## Product and Baseline Separation

- `bench:product` preserves a historical protocol. Desktop QA uses SAG2
  with optional JEV. The reader prepares PDF summary materials locally
  and sends text and full-page images to a multimodal model.
- General runner configurations are explicit evaluation methods. A benchmark
  method must not be described as the current application path merely because
  it imports `ragPipeline.ts`.
- `semantic-tree`, legacy PageIndex scoring, passage retrieval, traditional
  RAG, hybrid rerank, and long-section RAG are comparison or historical paths.
- `bench/src/runner/summary.ts` uses the legacy Hugging Face T5 helper.

## Reproducibility Rules

- Keep dataset identity, question IDs, prompt framing, model/endpoint identity,
  generation parameters, context budget, metric versions, and cache mode in
  result metadata.
- Do not compare runs with different slices or contracts in one ranking table.
- Retrieval failures for eligible questions remain in fixed denominators when
  the metric contract requires a zero observation.
- Final context text and page order must come from the same materialization
  operation; do not infer page order from display labels.
- A failed generation must not erase already completed retrieval observations.
- Preserve model/revision pins and explicit baseline identities.

## Generated Data

Cache, results, prepared inputs, minibatches, downloaded datasets and
local PDFs are machine-local. Keep them out of commits. The tracked smoke
fixture is documented in the [dataset guide](datasets/smoke/README.md).
Architecture documentation must not record their machine-specific sizes.

Use [`bench/README.md`](README.md) for CLI arguments and metric definitions.
