import { readActualToolchain, toolchainErrors } from './lib/install-contract.mjs'

const args = process.argv.slice(2)
if (args.some(argument => argument !== '--exact') || args.length > 1) {
  console.error('Usage: node scripts/verify-toolchain.mjs [--exact]')
  process.exitCode = 2
} else {
  const exact = args[0] === '--exact'
  const actual = readActualToolchain()
  const errors = toolchainErrors(actual, { exact })

  if (actual.platform === 'win32') {
    const build = Number(actual.release.split('.')[2])
    if (Number.isInteger(build) && build < 22000) {
      console.warn(`Windows best-effort support: expected=Windows 11 build >=22000 actual=${actual.release}`)
    }
  }

  console.log(JSON.stringify({ ...actual, mode: exact ? 'exact' : 'supported' }))
  if (errors.length) {
    for (const error of errors) console.error(error)
    process.exitCode = 1
  } else {
    console.log(`Toolchain verification passed (${exact ? 'exact' : 'supported'})`)
  }
}
