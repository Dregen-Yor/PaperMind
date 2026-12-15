import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import manifest from '../package.json' with { type: 'json' }

const targets = [
  { name: 'linux-x64', os: 'ubuntu-24.04', args: '--linux deb rpm --x64', formats: ['deb', 'rpm'] },
  { name: 'linux-arm64', os: 'ubuntu-24.04-arm', args: '--linux deb --arm64', formats: ['deb'] },
  { name: 'darwin-x64', os: 'macos-15-intel', args: '--mac dmg --x64', formats: ['dmg'] },
  { name: 'darwin-arm64', os: 'macos-15', args: '--mac dmg --arm64', formats: ['dmg'] },
  { name: 'win32-x64', os: 'windows-2025', args: '--win nsis --x64', formats: ['exe'] },
  { name: 'win32-arm64', os: 'windows-11-arm', args: '--win nsis --arm64', formats: ['exe'] },
]

export function plan(platform, tag) {
  if (tag !== undefined && tag !== 'v' + manifest.version) throw Error('Tag must match v' + manifest.version)
  const include = targets.filter(target => platform === 'all' || target.name.split('-')[0] === platform)
  if (!include.length) throw Error('Unknown platform')
  return { include }
}

function filename(target, format) {
  return `${manifest.name}-v${manifest.version}-${target.name}.${format}`
}

export function collect(name, source, output) {
  const target = targets.find(item => item.name === name)
  if (!target) throw Error('Unknown target')
  mkdirSync(output, { recursive: true })
  for (const format of target.formats) {
    const matches = readdirSync(source).filter(file => file.endsWith('.' + format))
    if (matches.length !== 1) throw Error(`Expected one ${format} for ${name}`)
    renameSync(join(source, matches[0]), join(output, filename(target, format)))
  }
}

export async function checksums(platform, dir) {
  const files = plan(platform).include.flatMap(target => target.formats.map(format => filename(target, format))).sort()
  if (readdirSync(dir).sort().join('\n') !== files.join('\n')) throw Error('Unexpected installer set')
  const lines = []
  for (const file of files) {
    const hash = createHash('sha256')
    const stream = createReadStream(join(dir, file))
    for await (const chunk of stream) hash.update(chunk)
    if (!stream.bytesRead) throw Error('Empty installer ' + file)
    lines.push(hash.digest('hex') + '  ' + file)
  }
  writeFileSync(join(dir, 'checksums-sha256.txt'), lines.join('\n') + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, selection] = process.argv
  if (command === 'plan') {
    const tag = process.env.GITHUB_EVENT_NAME === 'push' ? process.env.GITHUB_REF_NAME : undefined
    console.log('matrix=' + JSON.stringify(plan(selection, tag)))
  } else if (command === 'collect') {
    if (selection !== process.platform + '-' + process.arch) throw Error('Runner architecture mismatch')
    collect(selection, 'release', 'installers')
  } else if (command === 'checksums') {
    checksums(selection, 'artifacts').catch(error => {
      console.error(error)
      process.exitCode = 1
    })
  } else throw Error('Unknown release command')
}
