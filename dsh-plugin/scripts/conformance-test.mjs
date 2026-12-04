/**
 * Conformance checks for the things Plugin Manager reads before a plugin is ever
 * activated: the manifest, the exported icon, the localized display metadata, the
 * bundle patch, and the packaged file list. Runs without a DSH install.
 *
 *   node scripts/conformance-test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (relative) => readFileSync(join(root, relative), 'utf8')
const manifest = JSON.parse(read('package.json'))

const imageSignatures = [
  { name: 'png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { name: 'jpeg', bytes: [0xff, 0xd8, 0xff] },
  { name: 'webp', bytes: [0x52, 0x49, 0x46, 0x46] },
]

function assertIcon(relative) {
  assert.ok(existsSync(join(root, relative)), `icon ${relative} is missing`)
  const { size } = statSync(join(root, relative))
  assert.ok(size <= 256 * 1024, `icon ${relative} exceeds 256 KiB (${size} bytes)`)
  const head = readFileSync(join(root, relative)).subarray(0, 8)
  if (relative.endsWith('.svg')) {
    assert.match(head.toString('utf8'), /<svg|<\?xml/u, `icon ${relative} is not a valid SVG`)
    return
  }
  assert.ok(imageSignatures.some(({ bytes }) => bytes.every((byte, index) => head[index] === byte)), `icon ${relative} has no recognised image signature`)
}

// Manifest: bundle, exports, engines, no install scripts.
assert.equal(manifest.name, 'dsh-penx')
assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-windows\.[1-9]\d*)?$/u)
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
assert.ok(existsSync(join(root, manifest.dsh.bundle.patch)), 'bundle patch does not exist')
for (const entry of ['.', './client', './runtime', './locale/*.json', './icon', './package.json']) {
  assert.ok(entry in manifest.exports, `exports is missing ${entry}`)
}
assert.match(manifest.engines.dsh, /^\^0\.2\.3-alpha\.3$/u, 'engines.dsh should pin the supported DSH line')
for (const lifecycle of ['preinstall', 'install', 'postinstall']) {
  assert.equal(manifest.scripts?.[lifecycle], undefined, `unexpected ${lifecycle} script`)
}
assert.equal(manifest.bin?.['dsh-penx'], './scripts/penx-launcher.mjs')
const lock = JSON.parse(read('package-lock.json'))
assert.equal(lock.lockfileVersion, 3)
assert.equal(lock.version, manifest.version)
assert.equal(lock.packages?.['']?.version, manifest.version)
assert.deepEqual(lock.packages?.['']?.dependencies, manifest.dependencies, 'lockfile matches the runtime manifest')
console.log('manifest: bundle patch, exports, engines, and lifecycle scripts OK')

// Icon: the exported one must exist, be a real image, and stay inside the size limit.
assertIcon(manifest.exports['./icon'])
console.log(`icon: ${manifest.exports['./icon']} is a valid image within 256 KiB`)

// Locale: every supplied locale names a title and a description; a declared detail
// document must exist, otherwise the detail page breaks instead of falling back.
for (const file of ['locale/en.json', 'locale/zh.json']) {
  const { meta } = JSON.parse(read(file))
  assert.ok(meta?.title?.trim(), `${file} has no meta.title`)
  assert.ok(meta?.description?.trim(), `${file} has no meta.description`)
  if (meta.detail !== undefined) {
    assert.match(meta.detail, /^docs\/.+\.(md|markdown)$/u, `${file} meta.detail is malformed`)
    assert.ok(existsSync(join(root, meta.detail)), `${file} meta.detail points at a missing file`)
  }
}
console.log('locale: titles, descriptions, and any detail document are consistent')

// Bundle patch: pack-release composes the base patch with the connector layer, so
// check the pair that actually ships.
const patch = `${read('cordis.patch.yml')}\n${read('scripts/connector.patch.yml')}`
assert.match(patch, /@deepseek-ai\/dsh-mcp-manager\/server/u, 'patch does not insert the MCP manager server')
assert.match(patch, /toolLoading:\s*on-demand/u, 'patch does not load MCP tools on demand')
assert.match(patch, /penxRuntime\.mcpArgs/u, 'patch does not resolve the PenX runtime arguments')
console.log('patch: MCP manager row is present and loads tools on demand')

// Packaging: the runtime files and the patch must be shipped.
for (const required of ['lib', 'runtime', 'cordis.patch.yml', 'locale/*.json']) {
  assert.ok(manifest.files.includes(required), `files[] does not ship ${required}`)
}
assert.ok(manifest.files.some((entry) => entry.startsWith('icon.')), 'files[] does not ship an icon')
// `lib` and `runtime` are produced by the build and packaging steps; THIRD_PARTY.md
// comes from the release directory. Everything else must exist in the checkout.
for (const literal of ['cordis.patch.yml', 'icon.png', 'icon.svg', 'scripts/penx-launcher.mjs', 'scripts/runtime-paths.mjs']) {
  assert.ok(manifest.files.includes(literal), `files[] does not ship ${literal}`)
  assert.ok(existsSync(join(root, literal)), `files[] names a missing path: ${literal}`)
}
console.log('packaging: files[] ships the runtime, patch, locale, and icon')

console.log('conformance: PASS')
