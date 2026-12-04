import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { resolvePenProcess } from './runtime-paths.mjs'

const work = await mkdtemp(join(tmpdir(), 'penx-svg-paths-'))
after(() => rm(work, { recursive: true, force: true }))
const module = join(work, 'convert.mjs')
await build({ stdin: { resolveDir: dirname(import.meta.dirname), contents: `
  export { convertSvgPaths } from './src/import/svg-paths';
  export { prepareCapture } from './src/import/page-capture';
  export { convertPortable } from './src/import/portable';
  export { findChrome } from './src/render/browser';
` }, outfile: module, bundle: true, platform: 'node', format: 'esm' })
const { convertSvgPaths, prepareCapture, convertPortable, findChrome } = await import(pathToFileURL(module).href)

const svg = (children, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${children}</svg>`
const placement = { width: 14, height: 14, x: 36, y: 51 }
const convert = (markup, box = placement) => {
  let id = 0
  return convertSvgPaths(markup, box, () => `test${++id}`)
}
const icon = svg(`<svg viewBox="0 0 16 16" x="0px" y="0px" color="rgb(15, 17, 21)" fill="none">
  <g stroke="currentColor" stroke-width="1.3px">
    <path d="M2.37091 11.2501C1.58745 9.89288 1.32067 8.29835 1.61969 6.76006C2.4 3.2 5.2 1.4 8 1.5C12.4 1.4 15.3 5.5 14.4 9.2C13.5 13.6 9 15.9 5.6 14.06C4.75 13.5 4.25 12.2 2.03 14.33"/>
    <path d="M8 5V11"/><path d="M5 8H11"/>
  </g>
</svg>`, 'width="14" height="14"')

const paintFixture = svg(`
  <svg x="25%" y="10%" width="10" height="12" viewBox="10 20 5 6" preserveAspectRatio="xMaxYMid slice">
    <g opacity="0.55" fill="#952" color="#237799" fill-opacity="50%">
      <rect id="box" x="9" y="20" width="8" height="6" rx="1"/>
      <path id="loop" d="m10 22 q2 -2 3 1 t0 3 m-1 -1 l1 0 0 1z" fill-rule="evenodd" stroke="currentColor" stroke-width=".3" stroke-linecap="round" stroke-linejoin="bevel" transform="translate(1 2) rotate(30 10 22)"/>
      <ellipse cx="12" cy="23" rx=".75" ry=".5"/>
    </g>
  </svg>`, 'width="20" height="20"')

test('the expanded symbol maps to three separately editable stroke paths', () => {
  const result = convert(icon)
  assert.deepEqual([result.x, result.y, result.width, result.height, result.clip], [36, 51, 14, 14, true])
  const [symbol] = result.children
  assert.deepEqual([symbol.x, symbol.y, symbol.width, symbol.height, symbol.clip], [0, 0, 14, 14, true])
  assert.deepEqual(symbol.children.map(layer => layer.type), ['path', 'path', 'path'])
  assert.equal(new Set(symbol.children.map(layer => layer.id)).size, 3)
  for (const path of symbol.children) {
    assert.equal(path.stroke, '#0f1115')
    assert.equal(path.strokeWidth, 1.1375)
    assert.equal(path.strokeAlignment, 'center')
    assert.equal(path.fill, undefined)
    assert.ok(path.width > 0 && path.height > 0)
  }
  const [, vertical, horizontal] = symbol.children
  const [left, top] = vertical.viewBox
  assert.equal(vertical.x + (8 - left) * 0.875, 7)
  assert.equal(vertical.y + (5 - top) * 0.875, 4.375)
  assert.equal(horizontal.x + (5 - horizontal.viewBox[0]) * 0.875, 4.375)
  assert.equal(horizontal.y + (8 - horizontal.viewBox[1]) * 0.875, 7)
})

test('keeps nested viewport clipping, transforms, fill rule and paint opacity', () => {
  const [nested] = convert(paintFixture, { width: 20, height: 20 }).children
  assert.deepEqual([nested.x, nested.y, nested.width, nested.height, nested.clip], [5, 2, 10, 12, true])
  const [group] = nested.children
  assert.equal(group.opacity, 0.55)
  const [box, loop, ellipse] = group.children
  assert.equal(box.name, 'box')
  assert.equal(box.fill, '#99552280')
  assert.match(box.geometry, /A1 1/)
  assert.equal(loop.fillRule, 'evenodd')
  assert.equal(loop.stroke, '#237799')
  assert.equal(loop.strokeWidth, 0.6)
  assert.ok(Math.abs(loop.rotation + 30) < 1e-9)
  assert.equal(loop.strokeLinecap, 'round')
  assert.equal(loop.strokeLinejoin, 'bevel')
  assert.equal(ellipse.type, 'path')
})

test('unsupported SVG stays whole and never consumes IDs', () => {
  const shape = '<path d="M1 1L2 3L4 3Z"/>'
  for (const complex of [
    '<defs><linearGradient id="a"/></defs><path d="M1 1L2 3L4 3Z" fill="url(#a)"/>',
    shape + '<path d="M0 3H5" stroke="black" stroke-dasharray="2 1"/>',
    shape + '<path d="M0 3H5" stroke="black" transform="scale(2 1)"/>',
    shape + '<path d="M0 3H5" clip-path="url(#other)"/>',
    shape + '<path d="M0,,3H5"/>',
    shape + '<path d="M0 3 L 10"/>',
    shape + '<script>throw new Error()</script>',
    shape + '<use href="another.svg#icon"/>',
  ]) {
    assert.equal(convertSvgPaths(svg(complex), placement, () => assert.fail('The fallback must be atomic')), undefined, complex)
  }
})

test('portable captured SVG uses layers and complex markup keeps original image bytes', () => {
  const title = 'Test icon', url = 'https://example.invalid/', viewport = { w: 60, h: 50 }
  const fallback = svg('<path d="M1 1L2 3" stroke="black" stroke-dasharray="2 1"/>')
  const node = (tag, rect, extra = {}) => ({ tag, style: {}, rect, children: [], ...extra })
  const root = node('div', { x: 0, y: 0, ...viewport }, { children: [
    node('svg', { x: 1, y: 2, w: 14, h: 14 }, { rasterize: true, svgSource: icon }),
    node('svg', { x: 21, y: 22, w: 14, h: 14 }, { rasterize: true, svgSource: fallback }),
  ] })
  const capture = prepareCapture({ format: 'penx-page-capture', version: 1, url, title, warnings: [], payload: {
    version: 1, snapshot: { root, url, viewport, dpr: 1, captureEngine: 'portable-dom' }, images: [], fonts: [],
  } })
  const portable = convertPortable(capture)
  const [converted, original] = portable.data.children[0].children[0].children
  assert.equal(converted.children[0].children.length, 3)
  assert.equal(converted.fill, undefined)
  assert.deepEqual([...portable.vectorizedAssets], ['image-1.svg'])
  assert.deepEqual(original.fill, [{ type: 'image', url: 'image-2.svg', mode: 'stretch' }])
  assert.deepEqual([...portable.assets].map(([name, bytes]) => [name, bytes.toString()]), [['image-2.svg', fallback]])
})

test('the official renderer visually matches the SVG source', { skip: !process.env.PENX_TEST_NATIVE_SVG }, async () => {
  const cli = await resolvePenProcess()
  const executablePath = await findChrome()
  assert.ok(executablePath, 'Local Chromium is required for pixel comparison')
  const browser = await chromium.launch({ executablePath })
  try {
    const page = await browser.newPage()
    const savedIcon = process.env.PENX_TEST_SVG_FILE ? await readFile(process.env.PENX_TEST_SVG_FILE, 'utf8') : icon
    for (const [name, markup, size] of [['icon', savedIcon, 14], ['paint', paintFixture, 20]]) {
      const input = join(work, `${name}.pen`), exported = join(work, `${name}.svg`)
      const frame = convert(markup, { width: size, height: size })
      assert.ok(frame)
      await writeFile(input, JSON.stringify({ version: '2.25', children: [frame] }))
      await promisify(execFile)(cli.file, [...cli.args, '--in', input, '--export', exported, '--export-type', 'svg'], { env: cli.env, timeout: 90000 })
      const rendered = await readFile(exported, 'utf8')
      const diff = await page.evaluate(async ({ source, native, size }) => {
        const dimension = size * 8
        async function pixels(markup) {
          const canvas = document.createElement('canvas')
          canvas.width = canvas.height = dimension
          const context = canvas.getContext('2d')
          const image = new Image()
          image.src = `data:image/svg+xml,${encodeURIComponent(markup)}`
          await image.decode()
          context.fillStyle = 'white'
          context.fillRect(0, 0, dimension, dimension)
          context.drawImage(image, 0, 0, dimension, dimension)
          return context.getImageData(0, 0, dimension, dimension).data
        }
        const a = await pixels(source), b = await pixels(native)
        let error = 0, ink = 0
        for (let index = 0; index < a.length; index += 4) {
          for (let channel = 0; channel < 3; channel++) {
            error += Math.abs(a[index + channel] - b[index + channel])
            ink += 255 - a[index + channel]
          }
        }
        return error / ink
      }, { source: markup, native: rendered, size })
      assert.ok(diff < 0.09, `${name} chromatic difference was ${(diff * 100).toFixed(2)}% of reference ink`)
    }
  } finally { await browser.close() }
})
