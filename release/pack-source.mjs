// Public source export. Inputs are copied byte-for-byte unless explicitly promoted to the root.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)))
if (process.argv.length !== 3) throw new Error('usage: node release/pack-source.mjs <new-or-empty-output-directory>')
const destination = resolve(process.argv[2])
const files = new Set()
const add = (name) => files.add(name)
for (const name of [
  'LICENSE', '.github/workflows/release-smoke.yml',
  'release/THIRD_PARTY.md', 'release/windows-install.zh-CN.md', 'release/pack-source.mjs',
  'release/source/README.md', 'release/source/gitignore', 'release/source/gitattributes',
  'fixtures/penx-simple.pen', 'fixtures/import-demo.html', 'fixtures/import-demo.penx-capture.json',
  'design-kit/penx-blueprint.lib.pen', 'design-kit/penx-blueprint-system.png',
  'pencil-theme/Pencil 主题.lib.pen', 'pencil-theme/Pencil 主题 · 封面.png',
  'style-previews/penx-blueprint-web.webp', 'style-previews/penx-blueprint-web-app.webp',
  'style-previews/penx-blueprint-mobile.webp', 'style-previews/penx-signal.webp',
  'style-previews/penx-column.webp', 'style-previews/penx-grove.webp',
  'penx_live.html', 'penx_open_dialog.js', 'clip/frame_snapshot.mjs', 'pen-import/capture.mjs',
  'pen-import/current-page.js', 'pen-import/dev-source.mjs', 'pen-import/dev-source.test.mjs',
  // Three standalone synthetic fixtures, not live captures, screenshots, or private probes.
  'live-probe/client_chip_test.mjs', 'live-probe/native-embed-fixture.html', 'live-probe/native-recovery-test.mjs',
]) add(name)
for (const name of ['build.mjs', 'cordis.patch.yml', 'icon.png', 'icon.svg', 'package.json', 'package-lock.json',
  'tsconfig.json', 'locale/en.json', 'locale/zh.json']) add(`dsh-plugin/${name}`)
for (const name of [
  'README.npm.md', 'connector.patch.yml', 'portable-guides.txt', 'portable-workflow.md',
  'pack-release.mjs', 'stage-dependencies.mjs', 'runtime-files.mjs', 'penx-launcher.mjs', 'runtime-paths.mjs',
  'runtime-paths.d.mts', 'prepack.mjs', 'package-test.mjs', 'conformance-test.mjs', 'installed-mcp-test.mjs',
  'unit-test.mjs', 'public-smoke.mjs', 'local-test.mjs', 'browser-discovery.test.mjs', 'import-doctor-test.mjs',
  'catalog-resources.test.mjs', 'component-preview-test.mjs', 'design-assets-test.mjs', 'design-pages-test.mjs',
  'edit-integrity.test.mjs', 'electron-import.test.mjs', 'home-import-test.mjs', 'live-bridge-test.mjs', 'measure-test.mjs',
  'native-html-test.mjs', 'native-workspace-test.mjs', 'page-capture-test.mjs', 'page-state-mcp-test.mjs',
  'page-state-test.mjs', 'portable-storage-test.mjs', 'review-frames-test.mjs', 'svg-paints.test.mjs', 'svg-paths.test.mjs',
]) add(`dsh-plugin/scripts/${name}`)

// The TypeScript implementation is the only recursively included tree. Refuse new kinds of
// file here so a generated binary, scratch asset, or configuration file cannot silently ship.
async function includeSource(directory) {
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const name = `${directory}/${entry.name}`
    assert.match(entry.name, /^[\w.-]+$/u, `review unexpected source name ${name}`)
    assert(!entry.name.startsWith('.'), `review hidden source path ${name}`)
    assert(!/^(?:node_modules|asar-out|live-probe|backups|dist|coverage)$/iu.test(entry.name), `excluded source path ${name}`)
    if (entry.isDirectory()) await includeSource(name)
    else {
      assert(entry.isFile() && (/\.tsx?$/u.test(entry.name) || /\.test\.mjs$/u.test(entry.name) || name === 'dsh-plugin/src/mcp-tools.json'),
        `review unexpected source input ${name}`)
      add(name)
    }
  }
}
await includeSource('dsh-plugin/src')

// Root templates are needed both for the fresh repo and for rebuilding it with this exporter.
const copies = [...files].map(from => ({ from, to: from }))
copies.push({ from: 'release/source/README.md', to: 'README.md' }, { from: 'release/source/gitignore', to: '.gitignore' },
  { from: 'release/source/gitattributes', to: '.gitattributes' })
const dataByName = new Map()
for (const { from } of copies) {
  if (dataByName.has(from)) continue
  const path = join(root, from)
  assert.equal(await realpath(path), path, `source input must not cross a symlink: ${from}`)
  assert((await lstat(path)).isFile(), `source input must be a regular file: ${from}`)
  const data = await readFile(path)
  if (!['.png', '.webp'].includes(extname(from))) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    // Prevent common accidental credential/config leaks without printing matching values.
    assert(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|npm_[a-z0-9]{30,})\b|https?:\/\/[^/\s"'<>]+:[^/\s"'<>]+@[^/\s"'<>]+|(?:\/Users\/|\/home\/)[^/\s]+\/(?:Projects\/|\.config\/|\.nvm\/)|registry\.npmmirror\.com/iu.test(text),
      `review possible credential, private registry, or developer-specific path in ${from}`)
  }
  dataByName.set(from, data)
}

const manifest = JSON.parse(dataByName.get('dsh-plugin/package.json'))
const lock = JSON.parse(dataByName.get('dsh-plugin/package-lock.json'))
assert.equal(manifest.name, 'dsh-penx')
assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-windows\.[1-9]\d*)?$/u)
assert.equal(lock.lockfileVersion, 3)
assert.equal(lock.name, manifest.name)
assert.equal(lock.version, manifest.version)
assert.equal(lock.packages[''].version, manifest.version)
assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies)
assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies)
for (const [name, entry] of Object.entries(lock.packages)) {
  if (!name) continue
  assert.match(name, /^(?:node_modules\/[\w@./-]+)$/u)
  const url = new URL(entry.resolved)
  assert.equal(url.origin, 'https://registry.npmjs.org', `non-public registry in lock entry ${name}`)
  assert(!url.username && !url.password && !url.search && !url.hash && url.pathname.endsWith('.tgz'), `unexpected registry URL in lock entry ${name}`)
  assert.match(entry.integrity, /^sha(?:512|384|256|1)-[\w+/]+={0,2}$/u, `unpinned lock entry ${name}`)
}
const { runtimeFiles, runtimeAdditions } = await import('../dsh-plugin/scripts/runtime-files.mjs')
for (const name of runtimeFiles) assert(dataByName.has(name), `runtime input ${name} has not been approved for source export`)
for (const name of Object.values(runtimeAdditions)) assert(dataByName.has(`dsh-plugin/scripts/${name}`), `runtime input ${name} has not been approved for source export`)
const localTests = dataByName.get('dsh-plugin/scripts/local-test.mjs').toString('utf8')
for (const [, name] of localTests.matchAll(/['"]((?:\.\.\/)?[\w./-]+\.mjs)['"]/gu)) {
  const relative = name.startsWith('../') ? name.slice(3) : `dsh-plugin/${name}`
  assert(dataByName.has(relative), `local test suite ${relative} has not been approved for source export`)
}

// Fully validate the source before producing any copy. Only accept a fresh/empty output path.
const existing = await lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error })
if (existing) {
  assert(existing.isDirectory() && !existing.isSymbolicLink(), 'the export target must be a new or empty directory')
  assert.deepEqual(await readdir(destination), [], 'the export target must be empty')
}
const output = existing ? await realpath(destination) : join(await realpath(dirname(destination)), basename(destination))
const implementation = join(root, 'dsh-plugin', 'src')
assert(output !== root && output !== implementation && !output.startsWith(`${implementation}${sep}`), 'export target must be outside the implementation tree')
if (!existing) await mkdir(output)
const sums = []
for (const { from, to } of copies.toSorted((a, b) => a.to < b.to ? -1 : a.to > b.to ? 1 : 0)) {
  const input = dataByName.get(from)
  const data = to === 'README.md' ? input.toString('utf8').replaceAll('dsh-penx-VERSION.tgz', `dsh-penx-${manifest.version}.tgz`)
    .replaceAll('dsh-penx@VERSION', `dsh-penx@${manifest.version}`) : input
  const path = join(output, to)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data, { flag: 'wx', mode: 0o644 })
  sums.push(`${createHash('sha256').update(data).digest('hex')}  ${to}`)
}
await writeFile(join(output, 'SOURCE-SHA256SUMS.txt'), `${sums.join('\n')}\n`, { flag: 'wx', mode: 0o644 })
console.log(`Exported ${sums.length} allowlisted source files to ${output}`)
