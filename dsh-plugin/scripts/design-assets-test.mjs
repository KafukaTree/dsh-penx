import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const plugin = dirname(import.meta.dirname), runtime = dirname(plugin)
const work = await realpath(await mkdtemp(join(tmpdir(), 'penx-assets-test-')))
after(() => rm(work, { recursive: true, force: true }))
const module = join(work, 'export.mjs')
await build({ stdin: { resolveDir: plugin, contents: `
  export { exportDesignAssets } from './src/render/export-assets';
  export { resolvePenProcess } from './scripts/runtime-paths.mjs';
  export { findChrome } from './src/render/browser';
  export { applyBatch } from './src/operations';
  export { importPageState } from './src/import/page-state';
` }, bundle: true, outfile: module, format: 'esm', platform: 'node', target: 'node22' })
const { exportDesignAssets, resolvePenProcess, findChrome, applyBatch, importPageState } = await import(pathToFileURL(module).href)
const cli = await resolvePenProcess().catch(() => null)
const chrome = await findChrome()
const needsPen = { skip: cli ? false : 'requires local Pen CLI' }
const needsChrome = { skip: chrome ? false : 'requires local Chromium' }
const digest = data => createHash('sha256').update(data).digest('hex')
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU98AAAAASUVORK5CYII=', 'base64')
const swatch = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="11"><path id="original-path" d="M0 0H12V11Z" fill="#b84523"/></svg>\n'

async function fixture() {
  const folder = await mkdtemp(join(work, 'boards with spaces-'))
  const file = join(folder, 'states & buttons.pen')
  const icon = { type: 'icon', id: 'icon', name: 'Connection', library: 'lucide', icon: 'activity', width: 20, height: 20, fill: '#225599', x: 10, y: 8 }
  const text = { type: 'text', id: 'label', name: 'Caption', content: 'Never render the default', fontFamily: 'Inter', fontSize: 14, fill: '#161616', x: 4, y: 2 }
  const imageNode = { type: 'rectangle', id: 'pic', name: 'Photo', x: 40, width: 20, height: 10, fill: { type: 'image', url: './missing-in-default.png' } }
  const master = { type: 'frame', id: 'master', name: 'Library badge', reusable: true, width: 210, height: 32, layout: 'none', children: [text, icon, imageNode,
    { type: 'path', id: 'chevron', name: 'Chevron', geometry: 'M0 0L10 5L0 10Z', width: 10, height: 10, fill: '#629563', x: 80 },
    { type: 'rectangle', id: 'swatch', name: 'Artwork', width: 12, height: 11, x: 100, fill: { type: 'image', url: './art%20work.svg' } },
    { type: 'frame', id: 'subframe', name: 'Nested container', width: 8, height: 8, children: [{ type: 'rectangle', id: 'pip', width: 8, height: 8, fill: '#4188aa' }] },
  ] }
  const nested = { type: 'ref', id: 'part', ref: 'kit:master' }
  const card = { type: 'frame', id: 'card', name: 'Card definition', reusable: true, width: 220, height: 40, layout: 'none', children: [nested] }
  const instance = { type: 'ref', id: 'selected', name: 'Selected badge', ref: 'card', x: 900, y: 300, descendants: {
    'part/label': { content: 'Saved override <works>' }, 'part/pic': { fill: { type: 'image', url: './photo%20original.png' } },
  } }
  const group = { type: 'group', id: 'group', name: 'Two blocks', x: 1450, y: 900, children: [
    { type: 'rectangle', id: 'first', width: 16, height: 12, fill: '#a82419', x: 40, y: 20 },
    { type: 'rectangle', id: 'second', width: 16, height: 12, fill: '#183e85', x: 70, y: 40 },
  ] }
  const document = { version: '2.26', imports: { kit: './kit/library.pen', unused: './absent.pen' }, children: [
    { type: 'page', id: 'library', children: [card] },
    { type: 'page', id: 'states', children: [{ type: 'frame', id: 'ancestor', width: 2000, height: 1500, layout: 'none', children: [
      { type: 'text', id: 'excluded', content: 'NEVER EXPORT SIBLINGS' }, instance, group,
      { type: 'rectangle', id: 'unrelatedMissing', fill: { type: 'image', url: './unrelated-missing.png' } },
    ] }] },
  ] }
  await mkdir(join(folder, 'kit'))
  await writeFile(join(folder, 'photo original.png'), image)
  await writeFile(join(folder, 'kit/art work.svg'), swatch)
  await writeFile(join(folder, 'kit/library.pen'), JSON.stringify({ version: '2.25', children: [master] }))
  const raw = JSON.stringify(document)
  await writeFile(file, raw)
  const args = (node_ids, out, format) => ({ file_path: file, expected_revision: digest(raw), node_ids, output_directory: join(folder, out), ...(format && { format }) })
  return { folder, file, raw, args }
}

async function cliOverride(value, action) {
  const previous = process.env.PENX_PEN_CLI
  process.env.PENX_PEN_CLI = value
  try { return await action() } finally {
    if (previous === undefined) delete process.env.PENX_PEN_CLI
    else process.env.PENX_PEN_CLI = previous
  }
}

async function assertBundle(result, fallback) {
  const manifest = JSON.parse(await readFile(result.manifest, 'utf8'))
  const folder = result.outputDirectory
  assert.deepEqual(manifest.nodes.map(node => node.id), ['selected', 'group'])
  assert.equal(result.resourceCount, manifest.resources.length)
  assert.equal(result.warningCount, manifest.warnings.length)
  for (const node of result.nodes) {
    assert.equal(node.bytes, (await stat(node.path)).size)
    assert.equal(node.cssBytes, (await stat(node.css)).size)
  }
  const first = manifest.nodes[0]
  assert.equal(first.engine, fallback ? 'css-preview' : 'pen-html', JSON.stringify(first.warnings))
  assert.ok(first.nodeIds.includes('selected/part/label'))
  assert.ok(!first.nodeIds.includes('excluded'))
  const html = await readFile(join(folder, first.path), 'utf8')
  const css = await readFile(join(folder, first.css), 'utf8')
  assert.match(html, /Saved override &lt;works&gt;/)
  assert.match(html, /data-pen-node-id="selected\/part\/label"/)
  assert.doesNotMatch(html + css, /Never render the default|NEVER EXPORT SIBLINGS|file:\/\/|unrelated-missing|https?:\/\/(?!www\.w3\.org)/)
  assert.doesNotMatch(html, /\sstyle="/)
  const source = (nodeId, kind) => {
    const item = manifest.resources.find(resource => resource.uses.some(use => use.nodeId === nodeId && use.kind === kind))
    assert.ok(item, `Missing ${nodeId} ${kind}`)
    return join(folder, item.path)
  }
  assert.deepEqual(await readFile(source('selected/part/pic', 'image')), image)
  assert.equal(await readFile(source('selected/part/swatch', 'image'), 'utf8'), swatch)
  if (fallback) {
    assert.match(await readFile(source('selected/part/icon', 'icon'), 'utf8'), /<svg[^>]+xmlns=/)
    assert.match(await readFile(source('selected/part/chevron', 'vector'), 'utf8'), /<path\b/)
  }
  const artifacts = (await readdir(folder)).filter(name => name !== 'manifest.json' && name !== 'assets')
  const references = (await Promise.all(artifacts.map(name => readFile(join(folder, name), 'utf8')))).join('\n')
  assert.ok(manifest.resources.every(resource => references.includes(resource.path)), 'the bundle keeps unreferenced resources')
  assert.ok(manifest.resources.every(resource => !resource.path.startsWith('/') && resource.path.includes(resource.sha256)))
  assert.ok(!(await readdir(folder)).some(name => name.endsWith('.pen') || name.startsWith('.')))
}

test('real Pen HTML, isolated cross-page instance, original resources and portable browser output', needsPen, async () => {
  const { file, folder, args, raw } = await fixture()
  const result = await exportDesignAssets(runtime, args(['selected', 'group'], 'bundle'))
  await assertBundle(result, false)
  assert.equal(await readFile(file, 'utf8'), raw)
  if (!chrome) return
  const moved = join(work, basename(folder) + '-moved')
  await rename(result.outputDirectory, moved)
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    const network = [], problems = []
    page.on('request', request => { if (/^https?:/.test(request.url())) network.push(request.url()) })
    page.on('requestfailed', request => problems.push([request.url(), request.failure()]))
    await page.goto(pathToFileURL(join(moved, 'selection-1.html')).href)
    const box = await page.locator('[data-pen-node-id="selected"]').boundingBox()
    assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, 220, 40])
    assert.equal(await page.locator('[data-pen-node-id="selected/part/label"]').innerText(), 'Saved override <works>')
    assert.deepEqual(network, [])
    assert.deepEqual(problems, [])
  } finally { await browser.close() }
})

test('CSS fallback reuses exact path/icon geometry and reports the missing native dependency', async () => {
  const { args } = await fixture()
  await cliOverride(join(work, 'missing-pen'), async () => {
    const result = await exportDesignAssets(runtime, args(['selected', 'group'], 'fallback'))
    await assertBundle(result, true)
    assert.ok(result.warnings.some(warning => /PENX_PEN_CLI/.test(warning)))
    const isolated = await exportDesignAssets(runtime, args(['selected/part/label'], 'nested'))
    assert.deepEqual(JSON.parse(await readFile(isolated.manifest)).nodes[0].nodeIds, ['selected/part/label'])
    assert.equal(isolated.resourceCount, 0)
    assert.match(await readFile(isolated.html, 'utf8'), /Saved override &lt;works&gt;/)
    assert.doesNotMatch(await readFile(isolated.html, 'utf8'), /Chevron|Photo|<img\b/)
    const subtree = await exportDesignAssets(runtime, args(['selected/part/subframe'], 'instance-container'))
    assert.deepEqual(JSON.parse(await readFile(subtree.manifest)).nodes[0].nodeIds, ['selected/part/subframe', 'selected/part/pip'])
    assert.match(await readFile(subtree.html, 'utf8'), /data-pen-node-id="selected\/part\/pip"/)
    const vector = await exportDesignAssets(runtime, args(['selected/part/icon'], 'svg-source', 'svg'))
    assert.equal(vector.nodes[0].engine, 'source-svg')
    assert.match(await readFile(vector.nodes[0].path, 'utf8'), /<svg[^>]+width="20" height="20"/)
    await assert.rejects(exportDesignAssets(runtime, args(['group'], 'needs-native', 'svg')), /requires a successful native/)
  })
})

test('real Pen SVG exports isolated groups and materialized components; embedded pixels are disclosed', needsPen, async () => {
  const { args } = await fixture()
  const result = await exportDesignAssets(runtime, args(['selected', 'group'], 'svg', 'svg'))
  const [card, group] = await Promise.all(result.nodes.map(node => readFile(node.path, 'utf8')))
  assert.ok(result.nodes.every(node => node.engine === 'pen-svg'))
  assert.match(card, /viewBox="0 0 220 40"/)
  assert.match(card, /<path\b/)
  assert.match(card, /data:image\/png;base64,/)
  assert.doesNotMatch(card, /foreignObject|NEVER EXPORT SIBLINGS/)
  assert.match(group, /viewBox="0 0 46 32"/)
  assert.match(group, /#a82419/i)
  assert.match(group, /#183e85/i)
  assert.equal(result.warningCount, 1)
  assert.match(result.warnings[0], /embedded image/)
})

test('invalid selections, stale revisions, missing or external dependencies and occupied outputs produce no bundle', async () => {
  const { folder, args, file } = await fixture()
  const original = args(['group'], 'out')
  for (const [args, error] of [
    [{ ...original, expected_revision: '0'.repeat(64) }, /changed since/], [{ ...original, node_ids: [] }, /node_ids/],
    [{ ...original, node_ids: ['group', 'group'] }, /node_ids/], [{ ...original, node_ids: ['no-such-node'] }, /not found/],
    [{ ...original, output_directory: 'relative-dir' }, /absolute/],
    [{ ...original, output_directory: join(folder, '.penx-history', 'reserved') }, /history/],
    [{ ...original, framework: 'react' }, /requires format=component/],
    [{ ...original, format: 'component', framework: 'other' }, /framework must be/],
  ]) { await assert.rejects(exportDesignAssets(runtime, args), error); assert.ok(!existsSync(original.output_directory)) }
  // An unreadable image degrades to a transparent placeholder and a reported issue instead of failing the export.
  const degraded = await exportDesignAssets(runtime, args(['unrelatedMissing'], 'degraded-missing'))
  assert.deepEqual(degraded.issues.map(issue => issue.code), ['not-found'])
  assert.equal(degraded.resourceCount, 1)
  const of = (id, url) => ({ type: 'rectangle', id, width: 4, height: 4, fill: { type: 'image', url } })
  const newBoard = JSON.stringify({ version: '2.25', children: [
    of('remote', 'https://secret@example.test/file.png'), of('corrupt', 'broken.png'), of('nested', 'net.svg'),
    { type: 'ref', id: 'dangling', ref: 'missing' }, { type: 'ref', id: 'recursive', ref: 'recursive' },
  ] })
  await writeFile(file, newBoard)
  await writeFile(join(folder, 'broken.png'), 'bad')
  await writeFile(join(folder, 'net.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.test/remote.png"/></svg>')
  for (const [id, code] of [['remote', 'remote'], ['corrupt', 'content-mismatch']]) {
    const result = await exportDesignAssets(runtime, { ...original, expected_revision: digest(newBoard), node_ids: [id], output_directory: join(folder, `degraded-${id}`) })
    assert.deepEqual(result.issues.map(issue => issue.code), [code])
    assert.ok(!JSON.stringify(result).includes('secret@example.test'))
  }
  for (const [id, error] of [['nested', /another file or network/], ['dangling', /missing component/], ['recursive', /cycle component/]]) {
    await assert.rejects(exportDesignAssets(runtime, { ...original, expected_revision: digest(newBoard), node_ids: [id] }), error)
    assert.ok(!existsSync(original.output_directory))
  }
  const dest = join(folder, 'existing'), dangling = join(folder, 'dangling-link')
  await mkdir(dest)
  await symlink(join(folder, 'absent-target'), dangling)
  for (const out of [dest, file, dangling]) await assert.rejects(exportDesignAssets(runtime, { ...original, expected_revision: digest(newBoard), output_directory: out }), /already exists/)
  assert.equal(await readFile(file, 'utf8'), newBoard)
  assert.deepEqual(await readdir(dest), [])
  assert.ok(!(await readdir(folder)).some(name => name.startsWith('.penx-assets-')))
})

test('concurrent exports never replace an existing bundle, a changed board or asset prevents publication', async () => {
  const { folder, file, raw, args } = await fixture()
  const command = args(['selected'], 'raced')
  await cliOverride(join(folder, 'missing-pen'), async () => {
    const both = await Promise.allSettled([exportDesignAssets(runtime, command), exportDesignAssets(runtime, command)])
    assert.equal(both.filter(item => item.status === 'fulfilled').length, 1)
    const committed = await readFile(join(command.output_directory, 'manifest.json'))
    await assert.rejects(exportDesignAssets(runtime, command), /already exists/)
    assert.deepEqual(await readFile(join(command.output_directory, 'manifest.json')), committed)
  })
  const tool = join(folder, 'fake-pen.cjs')
  const run = async (change, dest, expected) => {
    await writeFile(tool, `#!${process.execPath}\nconst fs = require('node:fs'); ${change}\n`)
    await chmod(tool, 0o700)
    await cliOverride(tool, () => assert.rejects(exportDesignAssets(runtime, args(['selected'], dest)), expected))
    assert.ok(!existsSync(join(folder, dest)))
  }
  await run(`fs.appendFileSync(${JSON.stringify(file)}, '\\n')`, 'stale', /changed since/)
  await writeFile(file, raw)
  const alias = join(folder, 'current.pen'), other = join(folder, 'other.pen')
  await symlink(file, alias)
  await writeFile(other, raw)
  await writeFile(tool, `#!${process.execPath}\nconst fs = require('node:fs'); fs.unlinkSync(${JSON.stringify(alias)}); fs.symlinkSync(${JSON.stringify(other)}, ${JSON.stringify(alias)});`)
  const viaLink = { ...args(['selected'], 'retargeted'), file_path: alias }
  await cliOverride(tool, () => assert.rejects(exportDesignAssets(runtime, viaLink), /changed since/))
  assert.ok(!existsSync(viaLink.output_directory))
  await run(`fs.appendFileSync(${JSON.stringify(join(folder, 'photo original.png'))}, 'changed')`, 'changed-image', /dependency changed/)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(exportDesignAssets(runtime, args(['selected'], 'cancelled'), controller.signal), /abort/i)
  assert.ok(!(await readdir(folder)).some(name => name.startsWith('.penx-assets-')))
})

test('nested replacement refs retain library ownership, variant defaults follow saved axes and artifact names stay local', async () => {
  const { folder, file, args } = await fixture()
  const label = (id, content) => ({ type: 'text', id, content, fill: '#185535' })
  const variant = (id, mode, content) => ({ type: 'frame', id, reusable: { mode }, width: 64, height: 16, children: [label(`${id}-label`, content)] })
  const raw = JSON.stringify({ version: '2.25', imports: { kit: './kit/library.pen' }, children: [
    { type: 'frame', id: 'local-master', reusable: true, width: 16, height: 16, children: [label('local-text', 'From the overriding document')] },
    { type: 'ref', id: 'owner', ref: 'kit:master', descendants: { subframe: { type: 'ref', ref: 'local-master' }, pic: { enabled: false } } },
    { type: 'variants', id: 'variants', reusable: { mode: ['quiet', 'loud'] }, children: [variant('a', 'loud', 'Loud choice'), variant('b', 'quiet', 'Quiet choice')] },
    { type: 'ref', id: 'default', ref: 'variants' },
    { type: 'frame', id: '../raw<id>', name: 'Shared name', children: [label('px1', 'Named ../raw<id>')] },
    { type: 'frame', id: 'another', name: 'Shared name', children: [label('different', 'Another fragment')] },
  ] })
  await writeFile(file, raw)
  await cliOverride(join(folder, 'missing-pen'), async () => {
    const request = { ...args(['owner/subframe', 'default', 'variants', '../raw<id>', 'another'], 'named'), expected_revision: digest(raw) }
    const result = await exportDesignAssets(runtime, request)
    const [replacement, selected, variants, unusual, other] = await Promise.all(result.nodes.map(node => readFile(node.path, 'utf8')))
    assert.match(replacement, /From the overriding document/)
    assert.match(replacement, /data-pen-node-id="owner\/subframe\/local-text"/)
    assert.match(selected, /Quiet choice/)
    assert.doesNotMatch(selected, /Loud choice/)
    assert.match(variants, /Quiet choice/)
    assert.match(variants, /Loud choice/)
    assert.match(unusual, /Named \.\.\/raw&lt;id&gt;/)
    assert.match(unusual, /data-pen-node-id="px1"/)
    assert.doesNotMatch(unusual, /Another fragment/)
    assert.match(other, /Another fragment/)
    assert.ok(result.nodes.every(node => /^selection-\d+\.html$/.test(basename(node.path)) && dirname(node.path) === result.outputDirectory))
  })
})

async function componentPage(folder, check) {
  const mime = { mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' }
  const requests = []
  const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    requests.push(path)
    if (path === '/source') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end(`<!doctype html><title>Control export fixture</title>
        <h1>Device options</h1><button type="button">Sync now</button>
        <button type="button" aria-label="Close dialog">×</button><br>
        <input type="search" aria-label="Search device" placeholder="Search an option"><br>
        <input type="text" aria-label="Source URL" value="https://example.invalid/source"><br>
        <textarea aria-label="Device notes" placeholder="Same text">Same text</textarea><br>
        <input type="password" value="must-not-leak"><br>
        <input type="checkbox" aria-label="Send reports" checked disabled>
        <select aria-label="Mode"><option value="site-owned">Basic</option><option value="site-owned-2" selected>Advanced</option></select><br>
        <a href="/captured-private-destination?source=old" target="_blank">Browse skills directory</a>`)
      return
    }
    if (path === '/app/') {
      response.setHeader('Content-Type', 'text/html')
      response.end(`<!doctype html><style>
        body { color: tomato; margin: 19px }
        button, .selection-1-layer-1 { display: none !important; }
        main { width: 366px; height: 220px }
      </style><div id="outside" class="penx-stage">Host text</div><main id="first"></main><main id="second"></main><main id="theme"></main>`)
      return
    }
    if (!/^\/bundle\/(?:framework-app\.mjs|selection-\d+\.(?:mjs|css)|assets\/[a-f\d]+\.(?:svg|png|woff2))$/u.test(path)) {
      response.writeHead(404).end()
      return
    }
    const data = await readFile(join(folder, path.slice('/bundle/'.length))).catch(() => null)
    if (!data) response.writeHead(404).end()
    else response.writeHead(200, { 'Content-Type': mime[path.split('.').at(-1)] }).end(data)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let browser
  try {
    browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] })
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/app/`)
    await check(page, requests)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await new Promise(resolve => server.close(resolve))
  }
}

test('component uses saved edits, relocates assets, reflows nested layouts and binds independent keyboard and input controls', needsChrome, async () => {
  const { folder, file, args } = await fixture()
  const frame = { type: 'frame', id: 'interactive', name: 'Card', width: 'fill_container(300)', height: 'fit_content', clip: true,
    layout: 'vertical', gap: 6, fill: '#eca044', padding: 8, children: [
      { type: 'frame', id: 'row', layout: 'horizontal', width: 'fill_container', height: 38, gap: 4, children: [
        { type: 'frame', id: 'action', name: 'Action', width: 120, height: 'fill_container', padding: [0, 8], alignItems: 'center', fill: '#042433', children: [
          { id: 'action-label', type: 'text', content: 'Before edit', fontSize: 14, fill: '#fff' },
        ] },
        { id: 'capture-field', name: 'Search', type: 'frame', layout: 'none', width: 'fill_container', height: 'fill_container', fill: '#fff',
          metadata: { penxControl: { element: 'input', type: 'search', label: 'Search', placeholder: 'Find phrases' } }, children: [
            { id: 'capture-caption', name: 'Control text', type: 'text', content: 'Previously typed', x: 8, y: 6, fontSize: 16, fill: '#333' },
          ] },
      ] },
      { type: 'frame', id: 'capture-check', layout: 'none', width: 24, height: 24,
        metadata: { penxControl: { element: 'input', type: 'checkbox', label: 'Remember', checked: true } } },
      { type: 'ref', id: 'sample', ref: 'kit:master', descendants: { pic: { fill: { type: 'image', url: './photo%20original.png' } } } },
    ] }
  const design = { version: '2.25', imports: { kit: './kit/library.pen' }, children: [frame] }
  const raw = JSON.stringify(design)
  await writeFile(file, raw)
  const edited = await applyBatch({ file_path: file, expected_revision: digest(raw), document_wide: true,
    operations: [{ op: 'update', id: 'action-label', set: { content: 'Run saved edit' } }] })
  assert.equal(edited.applied, 1)
  const request = { ...args(['interactive', 'sample/label'], 'component source', 'component'), expected_revision: edited.revision }
  await assert.rejects(exportDesignAssets(runtime, { ...request, expected_revision: digest(raw) }), /changed since/)
  const result = await cliOverride(join(folder, 'missing-pen'), () => exportDesignAssets(runtime, request))
  const manifest = JSON.parse(await readFile(result.manifest, 'utf8'))
  assert.equal(result.format, 'component')
  assert.deepEqual(manifest.nodes.map(node => node.path), ['selection-1.mjs', 'selection-2.mjs'])
  assert.deepEqual(manifest.nodes[0].controls.map(control => control.id), ['capture-field', 'capture-check'])
  assert.ok(manifest.nodes[0].nodeIds.includes('sample/label'))
  assert.ok(manifest.warnings.some(warning => warning.includes('retain saved coordinates')))
  assert.doesNotMatch(await readFile(result.nodes[0].css, 'utf8'), /(?:^|\n)(?:html|body|main)\b/u)
  const moved = join(folder, 'release ü & assets')
  await rename(result.outputDirectory, moved)
  await componentPage(moved, async (page, requests) => {
    const api = await page.evaluate(async () => {
      const { mount, nodeIds, controlIds } = await import('/bundle/selection-1.mjs')
      const label = await import('/bundle/selection-2.mjs')
      const records = []
      const first = mount(document.querySelector('#first'), { bindings: {
        action: { onClick: event => records.push(['first', event.type]) },
        'capture-field': { onInput: (event, node) => records.push(['input', node.value]) },
      } })
      const second = mount(document.querySelector('#second'), { width: 290, overflow: 'visible', bindings: {
        action: { onClick: () => records.push(['second']) },
        'action-label': { text: 'Only second' },
        'capture-field': { value: '' },
      } })
      const third = label.mount(document.querySelector('#theme'), { bindings: {
        'sample/label': { element: 'a', href: '../app/#drawn' },
      } })
      await Promise.all([first.ready, second.ready, third.ready])
      window.instances = { first, second, third, records }
      const rect = (instance, id) => instance.getNode(id).getBoundingClientRect()
      return { nodeIds, controlIds, widths: [rect(first, 'interactive').width, rect(second, 'interactive').width],
        inputWidths: [rect(first, 'capture-field').width, rect(second, 'capture-field').width],
        overflow: [getComputedStyle(first.getNode('interactive')).overflow, getComputedStyle(second.getNode('interactive')).overflow],
        hostColor: getComputedStyle(document.querySelector('#outside')).color,
      }
    })
    assert.deepEqual(api.widths, [366, 290])
    assert.deepEqual(api.inputWidths, [226, 150])
    assert.deepEqual(api.overflow, ['hidden', 'visible'])
    assert.equal(api.hostColor, 'rgb(255, 99, 71)')
    assert.ok(api.nodeIds.includes('sample/swatch'))
    assert.deepEqual(api.controlIds, ['capture-field', 'capture-check'])
    assert.ok(await page.evaluate(() => {
      const { third } = window.instances
      const link = third.getNode('sample/label')
      link.focus()
      third.update({ 'sample/label': { text: 'Updated focused label' } })
      return third.element.shadowRoot.activeElement === link && link.tagName === 'A' && link.hash === '#drawn' &&
        link.getAttribute('aria-label') === 'Updated focused label'
    }))
    await page.getByRole('button', { name: 'Run saved edit' }).focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Space')
    await page.getByRole('button', { name: 'Only second' }).click()
    const firstInput = page.locator('#first').getByRole('searchbox', { name: 'Search' })
    assert.equal(await firstInput.getAttribute('placeholder'), 'Find phrases')
    assert.equal(await firstInput.inputValue(), 'Previously typed')
    await firstInput.fill('local value')
    assert.equal(await page.locator('#second').getByRole('searchbox').inputValue(), '')
    assert.equal(await page.locator('#first').getByRole('checkbox').isChecked(), true)
    await page.locator('#first').getByRole('checkbox').click()
    assert.equal(await page.locator('#second').getByRole('checkbox').isChecked(), true)
    const state = await page.evaluate(() => {
      const { first, second, records } = window.instances
      first.update({ 'action-label': { text: '<Updated>' }, 'capture-field': { value: 'Host value' } })
      const results = [first.getNode('action').getAttribute('aria-label'), first.getNode('capture-field').value, second.getNode('action-label').textContent]
      const removed = first.getNode('action')
      first.update({ action: { onClick: () => records.push(['updated']) } })
      removed.click()
      first.update({ action: { onClick: undefined } })
      removed.click()
      first.unmount()
      removed.click()
      return { results, records, removed: !first.element.isConnected, second: second.element.isConnected }
    })
    assert.deepEqual(state.results, ['<Updated>', 'Host value', 'Only second'])
    assert.deepEqual(state.records, [['first', 'click'], ['first', 'click'], ['second'], ['input', 'local value'], ['updated']])
    assert.equal(state.removed && state.second, true)
    assert.ok(requests.some(path => path.startsWith('/bundle/assets/') && path.endsWith('.png')), requests.join('\n'))
    assert.ok(requests.filter(path => path.startsWith('/bundle/assets/') && path.endsWith('.svg')).length >= 2, requests.join('\n'))
    assert.ok(!requests.some(path => path.startsWith('/app/assets/')), requests.join('\n'))
  })
})

for (const framework of ['react', 'vue']) {
  test(`${framework} wrapper mounts, applies current props and handlers, and cleans up or reports loader failures`, needsChrome, async () => {
    const { folder, file, args } = await fixture()
    const board = { version: '2.25', imports: { kit: './kit/library.pen' }, children: [
      { type: 'frame', id: 'panel', width: 220, height: 90, layout: 'vertical', gap: 4, children: [
        { type: 'text', id: 'button', name: 'Trigger', content: 'Saved label', fill: '#111111' },
        { type: 'frame', id: 'input', width: 200, height: 28, layout: 'none', metadata: { penxControl: { element: 'input', type: 'search', label: 'Query' } } },
        { type: 'ref', id: 'sample', ref: 'kit:master', descendants: { pic: { fill: { type: 'image', url: './photo%20original.png' } } } },
      ] },
      { type: 'frame', id: 'error', width: 48, height: 48 },
    ] }
    const raw = JSON.stringify(board)
    await writeFile(file, raw)
    const result = await cliOverride(join(folder, 'missing-pen'), () => exportDesignAssets(runtime, {
      ...args(['panel', 'error'], 'framework source', 'component'), expected_revision: digest(raw), framework,
    }))
    const manifest = JSON.parse(await readFile(result.manifest, 'utf8'))
    const entry = result.nodes[0].entry
    assert.equal(result.framework, framework)
    assert.equal(manifest.framework, framework)
    assert.deepEqual(manifest.nodes.map(node => node.entry.module), [`./selection-1.${framework}.mjs`, `./selection-2.${framework}.mjs`])
    assert.equal(manifest.nodes[0].path, 'selection-1.mjs')
    assert.equal(entry.exportName, 'default')
    assert.equal(entry.bytes, (await stat(entry.module)).size)
    assert.equal(entry.import, `import PenXComponent from ${JSON.stringify(entry.module)};`)
    assert.match(await readFile(result.nodes[0].css, 'utf8'), /var\(--penx-asset-\d+\)/u)

    const host = framework === 'react' ? `
      import { createElement, createRef, StrictMode } from 'react';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      const root = createRoot(document.querySelector('#first'));
      const ref = createRef();
      window.renderComponent = (props, failed) => flushSync(() => root.render(createElement(StrictMode, null,
        createElement(failed ? FailingComponent : PenXComponent, { ...props, ref, id: 'framework-host' }))));
      window.unmountComponent = () => root.unmount();
      window.componentHandle = () => ref.current;
    ` : `
      import { createApp, h, reactive, ref, shallowRef, nextTick } from 'vue';
      const refHandle = ref(null);
      const props = shallowRef({});
      const useFailure = ref(false);
      const app = createApp({ setup: () => () => h(useFailure.value ? FailingComponent : PenXComponent,
        { ...props.value, ref: refHandle, id: 'framework-host' }) });
      app.mount(document.querySelector('#first'));
      window.renderComponent = async (next, failed) => {
        props.value = { ...next, bindings: next.bindings && reactive(next.bindings) };
        useFailure.value = !!failed;
        await nextTick();
      };
      window.editBinding = async text => { props.value.bindings.button.text = text; await nextTick(); };
      window.unmountComponent = () => app.unmount();
      window.componentHandle = () => refHandle.value;
    `
    await build({ stdin: { contents: `${entry.import}\nimport FailingComponent from ${JSON.stringify(result.nodes[1].entry.module)};\n${host}`,
      resolveDir: plugin }, bundle: true, platform: 'browser', format: 'esm', nodePaths: [join(plugin, 'node_modules')],
      outfile: join(result.outputDirectory, 'framework-app.mjs') })
    const moved = join(folder, `${framework} release ü & assets`)
    await rename(result.outputDirectory, moved)
    await rename(join(moved, 'selection-2.css'), join(moved, 'unavailable.css'))

    await componentPage(moved, async (page, requests) => {
      await page.evaluate(() => import('/bundle/framework-app.mjs'))
      await page.evaluate(async () => {
        window.events = []
        const button = { element: 'button', text: 'Initial label', onClick: (event, node) => events.push([event.type, node.getAttribute('aria-label')]) }
        await window.renderComponent({ bindings: { button }, width: 185, onReady: instance => events.push(['ready', instance.getNode('button').localName]),
          onLoadError: error => events.push(['unexpected', error.message]) })
      })
      await page.waitForFunction(() => window.events.length > 0)
      const button = page.getByRole('button', { name: 'Initial label' })
      await button.click()
      const input = page.getByRole('searchbox', { name: 'Query' })
      await input.fill('uncontrolled input')
      await page.evaluate(async () => {
        window.originalButton = window.componentHandle().getNode('button')
        if (window.editBinding) {
          await window.editBinding('Reactive label')
          events.push(['reactive', window.originalButton.getAttribute('aria-label')])
        }
        await window.renderComponent({ bindings: { button: { element: 'button', text: 'Updated label', onClick: () => events.push(['latest']) } }, width: 197, height: '50%' })
      })
      await page.getByRole('button', { name: 'Updated label' }).click()
      assert.equal(await input.inputValue(), 'uncontrolled input')
      const size = () => page.locator('[data-pen-node-id=panel]').evaluate(node => [node.offsetWidth, node.offsetHeight])
      assert.deepEqual(await size(), [197, 110])
      assert.ok(await page.evaluate(() => window.componentHandle().getNode('button') === window.originalButton))
      await page.evaluate(() => window.renderComponent({ bindings: { button: { element: 'button' }, input: { value: 'Controlled input' } } }))
      await page.getByRole('button', { name: 'Saved label' }).click()
      assert.equal(await input.inputValue(), 'Controlled input')
      assert.deepEqual(await size(), [220, 90])
      assert.ok(await page.evaluate(() => window.componentHandle().getNode('button') === window.originalButton))
      await page.evaluate(() => window.renderComponent({ bindings: { button: { element: 'button', onClick: () => events.push(['leaked']) } } }))

      await page.evaluate(() => window.renderComponent({ onLoadError: error => events.push(['error', error.message]),
        onReady: () => events.push(['unexpected ready']) }, true))
      await page.waitForFunction(() => window.events.some(entry => entry[0] === 'error'))
      assert.equal(await page.locator('#framework-host penx-component').count(), 0)
      const events = await page.evaluate(() => {
        window.unmountComponent()
        window.originalButton.click()
        return window.events
      })
      assert.deepEqual(events.slice(0, -1), [['ready', 'button'], ['click', 'Initial label'],
        ...(framework === 'vue' ? [['reactive', 'Reactive label']] : []), ['latest']])
      assert.match(events.at(-1)[1], /Cannot load PenX stylesheet: .*\/selection-2\.css$/u)
      assert.ok(requests.some(path => path.startsWith('/bundle/assets/') && path.endsWith('.png')), requests.join('\n'))
      assert.ok(!requests.some(path => path.startsWith('/app/assets/')), requests.join('\n'))
    })
  })
}

test('component mounts an existing Pen theme control with an explicit semantic binding', { skip: !chrome || !cli }, async () => {
  const file = join(runtime, 'pencil-theme', 'Pencil 主题.lib.pen')
  const result = await exportDesignAssets(runtime, { file_path: file, expected_revision: digest(await readFile(file)),
    output_directory: join(work, 'theme bundle'), node_ids: ['primary-default'], format: 'component' })
  await componentPage(result.outputDirectory, async page => {
    const style = await page.evaluate(async () => {
      const { mount } = await import('/bundle/selection-1.mjs')
      const theme = mount(document.querySelector('#theme'), { bindings: { 'primary-default': { element: 'button' } } })
      await theme.ready
      const root = theme.element.shadowRoot.querySelector('[data-pen-component-root]')
      return { height: root.getBoundingClientRect().height, fill: getComputedStyle(root).backgroundColor }
    })
    assert.equal(await page.getByRole('button', { name: '继续' }).count(), 1)
    assert.equal(style.height, 40)
    assert.notEqual(style.fill, 'rgba(0, 0, 0, 0)')
  })
})

test('anonymous browser capture round trips through saved editable layers into native controls', needsChrome, async () => {
  const folder = await mkdtemp(join(work, 'capture-roundtrip-'))
  const bundle = join(folder, 'bundle')
  await componentPage(bundle, async page => {
    const imported = await importPageState(runtime, { url: new URL('/source', page.url()).href,
      out: join(folder, 'captured.pen'), wait: 0, viewport: '366x300', expectedText: 'Device options' })
    assert.equal(imported.ok, true, JSON.stringify(imported))
    assert.equal(imported.verification.converter, 'portable-dom')
    const saved = await readFile(imported.out, 'utf8')
    assert.match(saved, /penxControl/)
    assert.doesNotMatch(saved, /site-owned|must-not-leak|captured-private-destination/)
    const descendants = function* (node) {
      for (const child of node.children ?? []) {
        yield child
        yield* descendants(child)
      }
    }
    const layers = [...descendants(JSON.parse(saved))]
    const texts = layers.filter(layer => layer.type === 'text')
    const replaceText = (content, newContent) => {
      const layer = texts.find(layer => layer.content.trim() === content)
      assert.ok(layer, `Missing ${content} in ${JSON.stringify(texts.map(item => item.content))}`)
      return { op: 'update', id: layer.id, set: { content: newContent } }
    }
    const edits = await applyBatch({ file_path: imported.out, expected_revision: imported.revision, document_wide: true, operations: [
      replaceText('Sync now', 'Sync devices'), replaceText('×', 'Dismiss'), replaceText('https://example.invalid/source', 'https://example.invalid/edited'),
      replaceText('Browse skills directory', 'Open skills directory'),
    ] })
    assert.equal(edits.applied, 4)
    const result = await exportDesignAssets(runtime, { file_path: imported.out, expected_revision: edits.revision,
      output_directory: bundle, node_ids: [imported.rootId], format: 'component' })
    const { controls } = result.nodes[0]
    assert.deepEqual(controls.map(item => item.element).sort(), ['a', 'button', 'button', 'input', 'input', 'input', 'input', 'select', 'textarea'])
    const button = controls.find(control => control.element === 'button' && control.label === undefined)
    assert.ok(controls.some(control => control.element === 'button' && control.label === 'Close dialog'))
    const select = controls.find(control => control.element === 'select')
    const link = controls.find(control => control.element === 'a')
    assert.equal(link.label, undefined)
    assert.doesNotMatch(await readFile(result.nodes[0].path, 'utf8'), /captured-private-destination/)
    assert.deepEqual(select.options.map(option => [option.label, option.selected]), [['Advanced', true]])
    assert.ok(imported.warnings.some(warning => /full list of choices/.test(warning)))
    await page.evaluate(async ([buttonId, selectId]) => {
      const { mount } = await import('/bundle/selection-1.mjs')
      window.captureEvents = []
      const instance = mount(document.querySelector('#first'), { bindings: {
        [buttonId]: { onClick: () => window.captureEvents.push('clicked') },
        [selectId]: { onChange: (_event, node) => window.captureEvents.push(node.value) },
      } })
      await instance.ready
      window.captureInstance = instance
    }, [button.id, select.id])
    await page.getByRole('button', { name: 'Sync devices' }).click()
    assert.equal(await page.getByRole('button', { name: 'Close dialog' }).count(), 1)
    assert.equal(await page.getByRole('button', { name: 'Dismiss' }).count(), 0)
    const search = page.getByRole('searchbox', { name: 'Search device' })
    assert.equal(await search.getAttribute('placeholder'), 'Search an option')
    assert.equal(await search.inputValue(), '')
    const source = page.getByRole('textbox', { name: 'Source URL' })
    assert.equal(await source.inputValue(), 'https://example.invalid/edited')
    const notes = page.getByRole('textbox', { name: 'Device notes' })
    assert.equal(await notes.getAttribute('placeholder'), 'Same text')
    assert.equal(await notes.inputValue(), 'Same text')
    assert.equal(await page.locator('input[type=password]').inputValue(), '')
    const check = page.getByRole('checkbox', { name: 'Send reports' })
    assert.equal(await check.isChecked(), true)
    assert.equal(await check.isDisabled(), true)
    const mode = page.getByRole('combobox', { name: 'Mode' })
    assert.equal(await mode.inputValue(), select.options[0].value)
    await page.evaluate(([id, selected]) => {
      window.captureInstance.update({ [id]: { options: [selected, { label: 'Basic', value: 'basic' }] } })
    }, [select.id, select.options[0]])
    await mode.selectOption({ label: 'Basic' })
    assert.deepEqual(await page.evaluate(() => window.captureEvents), ['clicked', 'basic'])

    assert.deepEqual(await page.evaluate(id => {
      const { captureInstance: instance } = window
      const anchor = instance.getNode(id)
      return [anchor.tagName, anchor.getAttribute('href'), anchor.getAttribute('target')]
    }, link.id), ['A', null, null])
    assert.equal(await page.getByRole('link', { name: 'Open skills directory' }).count(), 0)
    await mode.focus()
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(id => {
      const anchor = window.captureInstance.getNode(id)
      return anchor.getRootNode().activeElement === anchor
    }, link.id), false)
    await page.evaluate(id => window.captureInstance.update({ [id]: { href: '#local-directory' } }), link.id)
    const activeLink = page.getByRole('link', { name: 'Open skills directory' })
    await mode.focus()
    await page.keyboard.press('Tab')
    assert.ok(await activeLink.evaluate(anchor => anchor.getRootNode().activeElement === anchor))
    await page.keyboard.press('Enter')
    await page.waitForURL(/#local-directory$/u)
    const destinations = await page.evaluate(id => {
      const { captureInstance: instance, captureEvents: events } = window
      const anchor = instance.getNode(id)
      instance.update({ [id]: { href: 'https://example.invalid/directory', target: '_blank', onClick(event, link) {
        event.preventDefault()
        events.push(link.href)
      } } })
      const changed = [anchor.href, anchor.target, anchor.rel]
      const rejected = ['javascript:alert(1)', 'JaVa\nScRiPt:alert(1)', 'data:text/html,unsafe'].map(href => {
        try { instance.update({ [id]: { href } }); return false } catch (error) { return error instanceof TypeError }
      })
      anchor.click()
      instance.update({ [id]: { href: null, target: null } })
      anchor.click()
      return { changed, rejected, cleared: [anchor.getAttribute('href'), anchor.getAttribute('target'), anchor.getAttribute('rel')], events }
    }, link.id)
    assert.deepEqual(destinations, { changed: ['https://example.invalid/directory', '_blank', 'noopener'],
      rejected: [true, true, true], cleared: [null, null, null], events: ['clicked', 'basic', 'https://example.invalid/directory'] })
    assert.equal(await activeLink.count(), 0)
  })
})
