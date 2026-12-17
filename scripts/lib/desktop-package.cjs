// Check both Rollup's rendered module graph and electron-builder's copied files.
const evaluationPaths = [
  /(^|\/)(bench|pdf-perf|ort|@huggingface|@napi-rs\/canvas[^/]*|onnxruntime[^/]*)(\/|$)/i,
  /docling-service\.json$|\.onnx$|ort-wasm-|libonnxruntime|providers_cuda/i,
  /\/utils\/(transformersEmbedder|modelCache|semanticRoute|passageRetrieval|ek5\/index)\.ts$/i,
]

function desktopPackageErrors(files, platform, arch) {
  const errors = []
  for (const file of files) {
    const path = file.replaceAll('\\', '/')
    if (evaluationPaths.some(pattern => pattern.test(path))) errors.push(file)
    if (!platform) continue
    const sqlite = path.match(/better-sqlite3\/prebuilds\/([^/]+)\.node$/)
    const sharp = path.match(/@img\/sharp-(?:libvips-)?([^/]+)\//)
    if ((sqlite || sharp) && (sqlite ?? sharp)[1] !== platform + '-' + arch) errors.push(file)
  }
  return errors
}
module.exports = { desktopPackageErrors }
