const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const checkRuntime = require('./check-packaged-runtime.cjs')

module.exports = async context => {
  await checkRuntime(context)
  const app = join(context.appOutDir, context.packager.appInfo.productFilename + '.app')
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
