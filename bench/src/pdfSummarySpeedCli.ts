import { runPdfSummarySpeed } from './pdfSummarySpeedRun'

// PDF.js diagnostics and errors can contain document content, source paths or URLs.
// Only the report below is meant for stdout.
console.log = console.warn = console.error = () => {}
runPdfSummarySpeed(process.argv.slice(2)).then(report => {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}).catch(() => {
  process.stderr.write('PDF 摘要评测失败。检查 PDF、参数和新输出文件。--live 需要 BENCH_LLM_API_KEY。\n')
  process.exitCode = 1
})
