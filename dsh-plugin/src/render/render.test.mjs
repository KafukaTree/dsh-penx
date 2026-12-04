import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { PNG } from 'pngjs'
import { chromium } from 'playwright-core'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const work = await realpath(await mkdtemp(join(tmpdir(), 'penx-render-test-')))
after(() => rm(work, { recursive: true, force: true }))
const bundle = join(work, 'render.mjs')
await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export { cachedThumbnail, render, renderFrame } from './index'
    export { findChrome } from './browser'
    export { trackHistory, recordSnapshot } from '../design-storage'
    export { homeDocuments } from '../host/workspace'
  ` },
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle,
})
const { render, renderFrame, findChrome, trackHistory, recordSnapshot, homeDocuments, cachedThumbnail } = await import(pathToFileURL(bundle).href)
const browser = { skip: await findChrome() ? false : 'requires a local Chrome or Chromium installation' }

async function board(name, frame, extra = {}) {
  const file = join(work, `${name}.pen`)
  await writeFile(file, JSON.stringify({ version: '2.25', ...extra, children: [frame] }))
  return file
}

function pixel(image, x, y) {
  const start = (image.width * y + x) * 4
  return [...image.data.subarray(start, start + 3)]
}

test('CSS preview uses portable generic fonts and paints fractional inset shadows', browser, async () => {
  const text = { type: 'text', id: 'mono', content: 'units', fontFamily: 'ui-monospace', fontSize: 12, fill: '#333' }
  const unsafe = { ...text, id: 'unsafe', content: 'literal font name', fontFamily: 'Custom\\\'; color: red; /*' }
  const effects = [
    { type: 'shadow', shadowType: 'inner', offset: { x: 0, y: 0 }, blur: 0, spread: 0.5, color: '#24242433' },
    { type: 'shadow', shadowType: 'outer', offset: { x: 1, y: 2 }, blur: 3, spread: -1, color: '#112233' },
    { type: 'shadow', shadowType: 'inner', blur: 0, spread: 8, color: '#333; color: red' },
  ]
  const file = await board('font-shadows', { type: 'frame', id: 'root', name: 'Effects', width: 120, height: 40,
    effect: effects, children: [text, unsafe] })
  const result = await render(root, { file, id: 'root', out: join(work, 'font-shadows-preview'), htmlOnly: true })
  const launched = await chromium.launch({ executablePath: await findChrome() })
  try {
    const page = await launched.newPage()
    await page.setContent(await readFile(result.html, 'utf8'))
    const style = await page.locator('[data-name="Effects"]').evaluate(el => {
      const [mono, unsafe] = el.children
      return { font: getComputedStyle(mono).fontFamily, color: getComputedStyle(unsafe).color, shadows: getComputedStyle(el).boxShadow }
    })
    assert.equal(style.font, 'ui-monospace, monospace')
    assert.equal(style.color, 'rgb(51, 51, 51)')
    assert.equal(style.shadows, 'rgba(36, 36, 36, 0.2) 0px 0px 0px 0.5px inset, rgb(17, 34, 51) 1px 2px 3px -1px')
  } finally {
    await launched.close()
  }
})

test('history preview loads the saved document with images and imports beside the original board', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>'
  await writeFile(join(work, 'red.svg'), svg)
  await board('kit', { type: 'rectangle', id: 'color', reusable: true, width: 8, height: 8, fill: '#abc123' })
  const frame = { type: 'frame', id: 'root', name: 'Original', width: 16, height: 8, children: [
    { type: 'rectangle', id: 'image', width: 8, height: 8, fill: { type: 'image', url: './red.svg' } },
    { type: 'ref', id: 'instance', ref: 'kit:color' },
  ] }
  const file = await board('asset-board', frame, { imports: { kit: './kit.pen' } })
  const options = { id: 'root', htmlOnly: true }
  const original = await render(root, { file, ...options, out: join(work, 'original') })
  await trackHistory(file)
  const snapshot = await recordSnapshot(file, await readFile(file), BigInt(Date.now()) * 1_000_000n)
  await board('asset-board', { ...frame, name: 'Replacement', children: [] })
  const saved = await render(root, { file: snapshot, ...options, out: join(work, 'saved') })
  const html = await readFile(saved.html, 'utf8')
  assert.equal(html, await readFile(original.html, 'utf8'))
  assert.ok(html.includes(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`))
  assert.ok(html.includes('#abc123'))
})

test('nested libraries and instance overrides load images beside the document that supplies each fill', browser, async () => {
  const kit = join(work, 'library assets')
  const nested = join(kit, 'parts')
  await mkdir(nested, { recursive: true })
  const name = 'color chip.svg'
  for (const [dir, color] of [[work, 'red'], [kit, 'green'], [nested, 'blue']]) {
    await writeFile(join(dir, name), `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="${color}"/></svg>`)
  }
  const image = { type: 'image', url: './color%20chip.svg' }
  const block = (id, fill) => ({ type: 'rectangle', id, width: 20, height: 20, fill })
  const ref = (id, target) => ({ type: 'ref', id, ref: target })
  const row = { type: 'frame', id: 'row', layout: 'horizontal', width: 60, height: 20,
    children: [ref('local', 'chip'), ref('nested', 'parts:chip'), block('custom', '#fff')] }
  const library = join(kit, 'row.lib.pen')
  const parts = join(nested, 'parts.lib.pen')
  await writeFile(library, JSON.stringify({ version: '2.25', imports: { parts: './parts/parts.lib.pen' }, children: [row, block('chip', image)] }))
  await writeFile(parts, '\ufeff' + JSON.stringify({ version: '2.25', children: [block('chip', image)] }))
  const file = await board('nested-libraries', { type: 'frame', id: 'root', width: 60, height: 20,
    children: [{ ...ref('instance', 'kit:row'), descendants: { custom: { fill: image } } }] },
  { imports: { kit: './library%20assets/row.lib.pen', unused: './unused.lib.pen' } })
  const resources = new Set()
  const shot = await render(root, { file, id: 'root', scale: 1, out: join(work, 'library-colors'), onResource: path => resources.add(path) })
  const png = PNG.sync.read(await readFile(shot.png))
  assert.deepEqual([pixel(png, 10, 10), pixel(png, 30, 10), pixel(png, 50, 10)], [[0, 128, 0], [0, 0, 255], [255, 0, 0]])
  assert.deepEqual(resources, new Set([library, parts, join(kit, name), join(nested, name), join(work, name)]))
})

test('group offsets accumulate relative to their parents, including a frame in flex layout', browser, async () => {
  const file = await board('groups', { type: 'frame', id: 'root', width: 160, height: 90, fill: '#fff', layout: 'horizontal', children: [
    { type: 'rectangle', id: 'spacer', width: 25, height: 1 },
    { type: 'frame', id: 'inner', width: 100, height: 90, layout: 'none', children: [
      { type: 'group', id: 'outer', x: 35, y: 30, children: [
        { type: 'group', id: 'nested', x: 5, y: 5, children: [
          { type: 'rectangle', id: 'red', x: 5, y: 5, width: 12, height: 12, fill: '#f00' },
        ] },
      ] },
    ] },
    { type: 'group', id: 'flow', x: 45, y: 70, children: [
      { type: 'rectangle', id: 'blue', x: 2, y: 2, width: 8, height: 8, fill: '#00f' },
    ] },
  ] })
  const { png } = await renderFrame(root, { file_path: file, frame_id: 'root' })
  const image = PNG.sync.read(png)
  assert.deepEqual(pixel(image, 75, 45), [255, 0, 0])
  assert.deepEqual(pixel(image, 10, 10), [255, 255, 255])
  assert.deepEqual(pixel(image, 130, 5), [0, 0, 255])
})

function checkPrintedPage(bytes, cssWidth, cssHeight) {
  // Chromium writes one uncompressed page dictionary per sheet, with the MediaBox in points.
  const pdf = bytes.toString('latin1')
  assert.ok(pdf.startsWith('%PDF-'))
  assert.equal([...pdf.matchAll(/\/Type\s*\/Page\b/g)].length, 1)
  const mediaBox = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(pdf)
  assert.ok(mediaBox, 'expected a Chromium page MediaBox')
  assert.ok(Math.abs(Number(mediaBox[1]) - cssWidth * 72 / 96) < 0.8, `PDF width: ${mediaBox[1]}pt`)
  assert.ok(Math.abs(Number(mediaBox[2]) - cssHeight * 72 / 96) < 0.8, `PDF height: ${mediaBox[2]}pt`)
}

test('Home invalidates thumbnails when an image or imported library changes, including images beside the library', browser, async t => {
  const state = join(work, 'state')
  const cache = join(state, 'thumbs')
  const kit = join(work, 'kit')
  await mkdir(kit)
  await mkdir(state)
  const previous = process.env.PENX_WORKSPACE_STATE_DIR
  process.env.PENX_WORKSPACE_STATE_DIR = state
  t.after(() => {
    if (previous === undefined) delete process.env.PENX_WORKSPACE_STATE_DIR
    else process.env.PENX_WORKSPACE_STATE_DIR = previous
  })

  const imageFill = url => ({ type: 'image', url, mode: 'stretch' })
  const swatch = (id, fill) => ({ type: 'rectangle', id, width: 100, height: 100, fill })
  async function paint(path, fill) {
    await writeFile(`${path}.tmp`, `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="${fill}"/></svg>`)
    await rename(`${path}.tmp`, path)
  }
  async function library(url) {
    await writeFile(join(kit, 'colors.lib.pen'), JSON.stringify({ version: '2.25', children: [swatch('block', imageFill(url))] }))
  }
  const direct = join(work, 'direct.svg')
  const imported = join(kit, 'attached.svg')
  await paint(direct, '#ff0000')
  await paint(imported, '#0000ff')
  await library('./attached.svg')
  const file = await board('home-image', { type: 'frame', id: 'root', width: 200, height: 100, layout: 'horizontal', children: [
    swatch('direct', imageFill('./direct.svg')), { type: 'ref', id: 'ref', ref: 'colors:block' },
  ] }, { imports: { colors: './kit/colors.lib.pen' } })
  await writeFile(join(state, 'recent.json'), JSON.stringify({ [file]: Date.now() }))
  const version = async () => (await homeDocuments()).recent.find(entry => entry.file === file).previewVersion
  const thumbnail = (version, runtime = root) => cachedThumbnail(runtime, { file, version }, cache)
  function colors(result, left, right) {
    assert.equal(result.state, 'ready')
    const image = PNG.sync.read(Buffer.from(result.image, 'base64'))
    assert.deepEqual(pixel(image, 30, 60), left)
    assert.deepEqual(pixel(image, 220, 60), right)
  }

  const red = [255, 0, 0], green = [0, 255, 0], blue = [0, 0, 255], yellow = [255, 255, 0]
  const original = await thumbnail(await version())
  colors(original, red, blue)
  const first = await version()
  const warm = await thumbnail(first, join(work, 'no-browser-helper'))
  assert.equal(warm.image, original.image, 'a warm disk hit must not need Chrome')
  await paint(direct, '#00ff00')
  assert.notEqual(await version(), first)
  assert.equal((await thumbnail(first)).state, 'changed')
  const directEdit = await thumbnail(await version())
  colors(directEdit, green, blue)
  assert.notEqual(directEdit.key, original.key)
  assert.equal(directEdit.revision, original.revision)

  const beforeImage = await version()
  await paint(imported, '#ffff00')
  assert.notEqual(await version(), beforeImage)
  colors(await thumbnail(await version()), green, yellow)

  const beforeLibrary = await version()
  await library('./replacement.svg')
  assert.notEqual(await version(), beforeLibrary)
  assert.equal((await thumbnail(await version())).state, 'unavailable')
  const missing = await version()
  await paint(join(kit, 'replacement.svg'), '#ff0000')
  assert.notEqual(await version(), missing)
  colors(await thumbnail(await version()), green, red)
  const restored = await version()
  await paint(imported, '#000000')
  assert.equal(await version(), restored, 'a library edit removed the old dependency')
})

for (const crop of [false, true]) {
  test(`PDF preserves PNG pixels and uses CSS page dimensions (${crop ? 'autocrop, fractional scale' : 'fixed, default 2×'})`, browser, async () => {
    const name = crop ? 'fit' : 'fixed'
    const width = 160
    const file = await board(name, { type: 'frame', id: 'root', width, height: crop ? 'fit_content' : 90,
      layout: 'vertical', fill: '#f00', children: [
        { type: 'rectangle', id: 'content', width, height: 31, fill: '#f00' },
      ],
    })
    const options = { id: 'root', file, ...(crop && { scale: 1.5 }) }
    const alone = await render(root, { ...options, out: join(work, `${name}-alone`) })
    const both = await render(root, { ...options, out: join(work, `${name}-both`), pdf: true })
    const image = PNG.sync.read(await readFile(both.png))
    assert.ok(image.data.equals(PNG.sync.read(await readFile(alone.png)).data), 'PNG changed with --pdf')
    assert.deepEqual([image.width, image.height], alone.pixelSize)
    assert.deepEqual(both.pixelSize, alone.pixelSize)
    assert.deepEqual(pixel(image, image.width - 1, 10), [255, 0, 0])
    if (crop) {
      assert.equal(image.width, 240)
      assert.ok(image.height >= 47 && image.height < 60, `cropped PNG height: ${image.height}px`)
      assert.deepEqual(pixel(image, 5, image.height - 1), [255, 255, 255])
    } else {
      assert.deepEqual(alone.pixelSize, [320, 180])
      assert.deepEqual(pixel(image, 319, 179), [255, 0, 0])
    }
    checkPrintedPage(await readFile(both.pdf), width, crop ? image.height / options.scale : 90)
  })
}
