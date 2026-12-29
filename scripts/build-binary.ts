/**
 * build-binary.ts — Builds the standalone binaries with Bun.
 *
 *   bun run scripts/build-binary.ts                       # this platform
 *   bun run scripts/build-binary.ts --all                 # every platform
 *   bun run scripts/build-binary.ts --target linux-arm64  # one platform
 *
 * Needs Bun >= 1.5 (older versions have no node:sqlite) and the dependencies of the
 * root and dashboard packages. Output: bin/claudestat-<platform>-<arch>[.exe]
 */

import { execFileSync, execSync } from 'child_process'
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'

const ROOT = path.join(import.meta.dirname, '..')
const OUT  = path.join(ROOT, 'bin')

const TARGETS: Record<string, string> = {
  'macos-arm64': 'bun-darwin-arm64',
  'macos-x64':   'bun-darwin-x64',
  'linux-x64':   'bun-linux-x64',
  'linux-arm64': 'bun-linux-arm64',
  'win-x64':     'bun-windows-x64',
}

function currentTarget(): string {
  const os = { darwin: 'macos', win32: 'win' }[process.platform as string] ?? 'linux'
  return `${os}-${process.arch}`
}

/** Files the CLI reads from the package at run time; inside the binary there is no package. */
function writeAssets(): void {
  const dashboard = fs.readdirSync(path.join(ROOT, 'dashboard', 'dist'), { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => path.relative(ROOT, path.join(e.parentPath, e.name)).replaceAll('\\', '/'))
    .sort()
  if (!dashboard.includes('dashboard/dist/index.html')) throw new Error('dashboard/dist has no index.html')

  const files: Record<string, string> = {}
  for (const file of ['package.json', 'hooks/event.js', ...dashboard]) {
    files[file] = fs.readFileSync(path.join(ROOT, file)).toString('base64')
  }
  const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16)
  fs.writeFileSync(path.join(ROOT, 'dist', 'binary-assets.json'), JSON.stringify({ hash, files }))
}

const args    = process.argv.slice(2)
const one     = args.includes('--target') ? args[args.indexOf('--target') + 1] : currentTarget()
const targets = args.includes('--all') ? Object.keys(TARGETS) : [one]
for (const t of targets) {
  if (!TARGETS[t]) throw new Error(`Unknown target "${t}". Use one of: ${Object.keys(TARGETS).join(', ')}`)
}

execSync('npx tsc', { cwd: ROOT, stdio: 'inherit' })
execSync('npm run build:dashboard:only', { cwd: ROOT, stdio: 'inherit' })
writeAssets()
fs.mkdirSync(OUT, { recursive: true })
for (const t of targets) {
  const outfile = path.join(OUT, `claudestat-${t}${t.startsWith('win') ? '.exe' : ''}`)
  // process.execPath is the Bun running this script
  execFileSync(process.execPath, [
    'build', '--compile', '--target', TARGETS[t], '--outfile', outfile,
    // Hooks run inside the user's projects: their bunfig.toml could run code here, their .env redirect us
    '--no-compile-autoload-bunfig', '--no-compile-autoload-dotenv',
    path.join(ROOT, 'scripts', 'binary-entry.ts'),
  ], { cwd: ROOT, stdio: 'inherit' })
}
// npm publishes dist/, and only the binaries need this file
fs.rmSync(path.join(ROOT, 'dist', 'binary-assets.json'))
