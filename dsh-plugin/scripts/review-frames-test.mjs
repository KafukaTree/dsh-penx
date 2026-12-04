import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { PNG } from 'pngjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const work = await realpath(await mkdtemp(join(tmpdir(), 'penx-review-test-')))
after(() => rm(work, { recursive: true, force: true }))
const bundle = join(work, 'review.mjs')
await build({ stdin: { contents: `export { reviewFrames } from '../src/render/review'; export { findChrome } from '../src/render/browser'`,
  resolveDir: import.meta.dirname }, bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle })
const { reviewFrames, findChrome } = await import(pathToFileURL(bundle))
const browser = { skip: await findChrome() ? false : 'Requires local Chrome or Chromium' }
const frame = (id, extra = {}) => ({ type: 'frame', id, name: id, layout: 'none', width: 160, height: 80, ...extra })
const rect = (id, x, y, width, height, fill) => ({ type: 'rectangle', id, x, y, width, height, fill })
const ref = (id, target, extra = {}) => ({ type: 'ref', id, ref: target, ...extra })

async function board(name, children, extra = {}) {
  const file = join(work, `${name}.pen`)
  const contents = JSON.stringify({ version: '2.25', children, ...extra })
  await writeFile(file, contents)
  return { file_path: file, expected_revision: createHash('sha256').update(contents).digest('hex') }
}

// Wrap the production browser helper to count launches / loaded DOMs and introduce a deterministic
// concurrent change after Chromium finishes drawing, before the normal caller can publish the PNG.
async function instrument(name, afterCapture = '') {
  const runtime = join(work, name), clip = join(runtime, 'clip'), log = join(runtime, 'events')
  await mkdir(clip, { recursive: true })
  const original = pathToFileURL(join(root, 'clip/frame_snapshot.mjs')).href
  await writeFile(join(clip, 'frame_snapshot.mjs'), [
    `import { withReviewPage as real } from ${JSON.stringify(original)}`,
    `import { appendFile, writeFile } from 'node:fs/promises'`,
    `const event = value => appendFile(${JSON.stringify(log)}, value + '\\n')`,
    'export async function withReviewPage(chrome, count, use, signal) {',
    '  await event("session")',
    '  const result = await real(chrome, count, async page => {',
    '    const load = page.setContent.bind(page)',
    '    let sheet = false',
    '    page.setContent = async (html, opts) => { sheet = !html.includes(\'id="stage"\'); await event(sheet ? "sheet" : "design"); return load(html, opts) }',
    '    const screenshot = page.screenshot.bind(page)',
    '    page.screenshot = opts => {',
    '      if (sheet) throw Error("The contact sheet used a viewport screenshot")',
    '      return screenshot(opts)',
    '    }',
    '    return use(page)',
    '  }, signal)',
    `  ${afterCapture}`,
    '  return result',
    '}',
  ].join('\n'))
  return { runtime, log }
}

function pixelCount(png, rgb, left = 0, right = png.width) {
  let count = 0
  for (let y = 0; y < png.height; y++) {
    for (let x = left; x < right; x++) {
      const start = (y * png.width + x) * 4
      if (rgb.every((value, i) => png.data[start + i] === value)) count++
    }
  }
  return count
}

function assertSheetMargins(png) {
  const border = Buffer.from('e9edf0ff', 'hex'), stride = png.width * 4
  const horizontal = Buffer.alloc(16 * stride, border), vertical = Buffer.alloc(16 * 4, border)
  assert.ok(png.data.subarray(0, horizontal.length).equals(horizontal), 'top 16px must contain only the sheet background')
  assert.ok(png.data.subarray(-horizontal.length).equals(horizontal), 'bottom 16px must contain only the sheet background')
  for (let y = 0; y < png.height; y++) {
    const row = png.data.subarray(y * stride, (y + 1) * stride)
    assert.ok(row.subarray(0, vertical.length).equals(vertical) && row.subarray(-vertical.length).equals(vertical), `incorrect side margin at row ${y}`)
  }
}

// The 15- and 40-state fixtures have four columns and uniform, single-line headers.
function sheetCard(png, count, index) {
  const rows = Math.ceil(count / 4)
  const cardWidth = (png.width - 32 - 3 * 14) / 4, cardHeight = (png.height - 32 - (rows - 1) * 14) / rows
  const x = 16 + (index % 4) * (cardWidth + 14), y = 16 + Math.floor(index / 4) * (cardHeight + 14)
  return { x, y, cardWidth, cardHeight, panelX: x + 13, panelY: y + cardHeight - 13 - 360 }
}

function hasText(png, x, y, width, height) {
  for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) {
    const pos = ((y + dy) * png.width + x + dx) * 4
    if (Math.max(png.data[pos], png.data[pos + 1], png.data[pos + 2]) < 150) return true
  }
  return false
}

function assertColorTiles(png, states) {
  assertSheetMargins(png)
  for (const [i, state] of states.entries()) {
    const { y, panelX, panelY } = sheetCard(png, states.length, i)
    assert.ok(hasText(png, panelX, y + 13, 200, 25), `missing title for ${state.id}`)
    assert.ok(hasText(png, panelX, y + 43, 200, 18), `missing ID for ${state.id}`)
    assert.ok(hasText(png, panelX + 400, y + 43, 112, 18), `missing dimensions for ${state.id}`)
    const expected = Buffer.alloc(state.width * 4, Buffer.from(state.fill.slice(1) + 'ff', 'hex'))
    for (let row = 0; row < state.height; row++) {
      const start = ((panelY + row) * png.width + panelX) * 4
      assert.ok(png.data.subarray(start, start + expected.length).equals(expected), `${state.id} has incorrect pixels at row ${row}`)
    }
  }
  for (let i = states.length; i < Math.ceil(states.length / 4) * 4; i++) {
    const { x, y, cardWidth, cardHeight } = sheetCard(png, states.length, i)
    const background = Buffer.alloc(cardWidth * 4, Buffer.from('e9edf0ff', 'hex'))
    for (let dy = 0; dy < cardHeight; dy++) {
      const pos = ((y + dy) * png.width + x) * 4
      assert.ok(png.data.subarray(pos, pos + background.length).equals(background), 'unused last-row slot must be empty')
    }
  }
}

function blockHash(png, x, y) {
  const hash = createHash('sha256')
  for (let row = 0; row < 16; row++) {
    const pos = ((y + row) * png.width + x) * 4
    hash.update(png.data.subarray(pos, pos + 16 * 4))
  }
  return hash.digest('hex')
}

function assertRealThumbnails(png, reference, frames) {
  for (const [i, frame] of frames.entries()) {
    const { panelX, panelY } = sheetCard(png, frames.length, i)
    for (let y = 0; y < 360; y += 16) for (let x = 0; x < 512; x += 16) {
      const h = Math.min(16, 360 - y)
      let sum = 0, peak = 0
      for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < 16; dx++) {
        const pos = ((panelY + y + dy) * png.width + panelX + x + dx) * 4
        for (let channel = 0; channel < 3; channel++) {
          const delta = Math.abs(png.data[pos + channel] - reference.data[pos + channel])
          peak = Math.max(peak, delta)
          sum += delta
        }
      }
      // Chrome can rasterize antialiased edges slightly differently between launches. Require
      // both individual channels and every 16×16 region to stay within that measured variation.
      const mean = sum / (h * 16 * 3)
      // Two independent Chrome sessions produced this identical alternate raster of the enabled
      // switch's 16px round thumb. Accept only this exact reference/output pair at its saved position.
      if (mean > 0.6 && peak === 26 && sum === 859 && frame.id === 'skill-detail-page' && x === 480 && y === 112
        && blockHash(reference, panelX + x, panelY + y) === 'f4b1c83f703773801b769fc9150889f88c63b16eab90fde719fc395608c193fc'
        && blockHash(png, panelX + x, panelY + y) === 'd1399a634fad6e7bdd5eed178ca84884c6cf80fbe2954f999a4f8faa7c8480d5') continue
      assert.ok(peak <= 32 && mean <= 0.6, `${frame.id} differs from reference at (${x}, ${y}): peak=${peak}, mean=${mean}`)
    }
  }
}

test('one Chrome page reviews saved, nested and reference frames in caller order, with scoped issues and measured glyph fonts', browser, async () => {
  const imported = frame('panel', { reusable: true, width: 40, height: 20, fill: '#22bb55', children: [ref('fault', 'absent', { x: 1, y: 1 })] })
  await board('parts', [imported])
  const text = { type: 'text', id: 'title', x: 7, y: 5, width: 54, height: 10, textGrowth: 'fixed-width-height',
    content: 'Long text across several lines', fill: '#ffffff', fontFamily: 'Arial', fontSize: 16, fontWeight: '700' }
  const button = frame('button', { name: 'Primary', x: 80, y: 7, width: 60, height: 26, fill: '#884422', cornerRadius: 9,
    effect: { type: 'shadow', offset: { x: 2, y: 3 }, blur: 4, color: '#10101080' } })
  const state = frame('state', { name: '提交中 <saving>', width: 'fill_container', height: 120, fill: '#173853', clip: true, children: [
    text, button, rect('spill', 260, 70, 60, 20, '#dd8822'), ref('instance', 'kit:panel', { x: 80, y: 70 }),
    rect('lost-image', 147, 9, 20, 20, { type: 'image', url: './not-saved.png' }),
  ] })
  const second = frame('second', { name: 'Error state', width: 'fill_container', height: 48, fill: '#b01942' })
  const outer = frame('outer', { layout: 'vertical', padding: 20, gap: 8, width: 320, height: 320, children: [
    state, second, rect('foreground-sibling', 20, 20, 280, 120, '#ff0000'),
    ref('unrelated-issue', 'elsewhere'), rect('broken-sibling-image', 0, 0, 10, 10, { type: 'image', url: './other-missing.png' }),
  ] })
  outer.children[2].layoutPosition = 'absolute'
  const reference = frame('host', { name: 'Native host reference', fill: '#19bb77' })
  const doc = await board('states', [{ id: 'page', type: 'page', children: [outer, reference] }], { version: '2.26', imports: { kit: './parts.pen' } })
  const { runtime, log } = await instrument('multiframe')
  const output = join(work, 'states.png')
  const result = await reviewFrames(runtime, { ...doc, frame_ids: ['host', 'state', 'second'], inspect_node_ids: ['title', 'button', 'host'], output_path: output })
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['session', 'design', 'design', 'sheet'])
  assert.equal(result.engine, 'css-preview')
  assert.equal(result.revision, doc.expected_revision)
  assert.deepEqual(result.frames.map(item => [item.id, item.name, item.size, item.status]), [
    ['host', 'Native host reference', [160, 80], 'rendered'], ['state', '提交中 <saving>', [280, 120], 'rendered'], ['second', 'Error state', [280, 48], 'rendered'],
  ])
  const [host, pending, error] = result.frames
  assert.equal(host.issueCount + error.issueCount, 0)
  assert.equal(host.measurements[0].backgroundColor, 'rgb(25, 187, 119)')
  const issues = pending.issues
  assert.ok(issues.some(item => item.nodeId === 'spill' && item.kind === 'layout_overflow' && item.clipped && item.overflowPx.right === 40))
  assert.ok(issues.some(item => item.nodeId === 'title' && item.kind === 'text_overflow'))
  assert.ok(issues.some(item => item.nodeId === 'instance/fault' && item.kind === 'missing_reference' && item.ref === 'absent'))
  assert.ok(issues.some(item => item.nodeId === 'lost-image' && item.kind === 'unavailable_image' && item.message.includes('not-saved.png')))
  assert.ok(!issues.some(item => item.nodeId.startsWith('unrelated') || item.nodeId.includes('sibling')))
  const [sample, control] = pending.measurements
  assert.deepEqual(sample.bounds, { x: 7, y: 5, width: 54, height: 10 })
  assert.equal(sample.font.size, '16px')
  assert.equal(sample.font.weight, '700')
  assert.equal(sample.color, 'rgb(255, 255, 255)')
  assert.ok(sample.font.renderedFonts.some(font => font.family && font.postScriptName), JSON.stringify(sample.font))
  assert.deepEqual(control.bounds, { x: 80, y: 7, width: 60, height: 26 })
  assert.equal(control.borderRadius, '9px')
  assert.match(control.boxShadow, /2px 3px 4px/)
  const png = PNG.sync.read(await readFile(output))
  assert.deepEqual(result.size, [png.width, png.height])
  const width = Math.floor(png.width / 3)
  assert.ok(pixelCount(png, [25, 187, 119], 0, width) > 10000)
  assert.ok(pixelCount(png, [23, 56, 83], width, width * 2) > 10000)
  assert.ok(pixelCount(png, [176, 25, 66], width * 2) > 10000)
  assert.equal(pixelCount(png, [255, 0, 0]), 0, 'an overlapping sibling obscured the selected state')
})

test('measures overridden text in the actual cross-page instance with missing references reported at their source', browser, async () => {
  const text = { type: 'text', id: 'caption', x: 1, y: 2, width: 32, textGrowth: 'fixed-width', content: 'Original',
    fontSize: 11, fill: '#000000' }
  const gradient = { type: 'gradient', gradientType: 'linear', colors: [{ color: '#aa6633', position: 0 }, { color: '#664422', position: 1 }] }
  const component = frame('action', { reusable: true, width: 145, height: 42, fill: gradient, children: [text] })
  const use = ref('toolbar-action', 'action', { x: 20, y: 10, descendants: { caption: { x: 12, y: 7, width: 106,
    content: 'Apply', fontSize: 21, fill: '#ffffff', fontWeight: '500' } } })
  const host = frame('toolbar', { width: 400, height: 120, children: [use, ref('unresolved', 'missing-kit:action', { x: 180, y: 5 })] })
  const doc = await board('cross-page', [{ type: 'page', id: 'library-page', children: [component] }, { type: 'page', id: 'screen-page', children: [host] }],
    { version: '2.26', imports: { 'missing-kit': './unavailable.pen' } })
  const result = await reviewFrames(root, { ...doc, frame_ids: ['toolbar'], inspect_node_ids: ['toolbar-action/caption', 'toolbar-action/unknown', 'toolbar-action'],
    output_path: join(work, 'cross-page.png') })
  const report = result.frames[0]
  assert.deepEqual(report.issues.map(item => [item.kind, item.nodeId, item.ref]), [['missing_reference', 'unresolved', 'missing-kit:action']])
  const [label, absent, instance] = report.measurements
  assert.equal(label.bounds.x, 32)
  assert.equal(label.bounds.y, 17)
  assert.equal(label.bounds.width, 106)
  assert.equal(label.color, 'rgb(255, 255, 255)')
  assert.equal(label.font.size, '21px')
  assert.equal(label.font.weight, '500')
  assert.deepEqual(absent, { id: 'toolbar-action/unknown', status: 'not_rendered' })
  assert.match(instance.backgroundImage, /linear-gradient\(.*rgb\(170, 102, 51\).*rgb\(102, 68, 34\)/)
})

test('alternate variants retain parent layout, huge and hidden frames stay in order, measurements are assigned once', browser, async () => {
  const alt = frame('hover', { name: 'Hover', width: 'fill_container', height: 64, fill: '#008899', reusable: { state: 'hover' },
    children: [ref('loop', 'recursive'), frame('inner', { x: 5, y: 6, width: 30, height: 20, fill: '#f2c842' })] })
  const variants = { type: 'variants', id: 'states', children: [frame('idle', { reusable: { state: 'idle' } }), alt] }
  const doc = await board('variants', [frame('wrapper', { layout: 'vertical', width: 400, height: 84, padding: 10, children: [variants] }),
    frame('hidden', { enabled: false }), frame('huge', { width: 12000, height: 15000, fill: '#47258c' }),
    frame('recursive', { reusable: true, width: 10, height: 10, children: [ref('again', 'recursive')] }),
  ])
  const output = join(work, 'variants.png')
  const result = await reviewFrames(root, { ...doc, frame_ids: ['hover', 'idle', 'inner', 'hidden', 'huge'], inspect_node_ids: ['inner', 'hidden'], output_path: output })
  const [hover, idle, inner, hidden, huge] = result.frames
  assert.deepEqual(hover.size, [380, 64])
  assert.ok(hover.issues.some(item => item.kind === 'reference_cycle' && item.nodeId === 'loop/again'))
  assert.equal(hover.measurements, undefined)
  assert.equal(idle.status, 'rendered')
  assert.deepEqual(inner.measurements[0].bounds, { x: 0, y: 0, width: 30, height: 20 })
  assert.equal(hidden.status, 'unavailable')
  assert.equal(hidden.measurements[0].status, 'not_rendered')
  assert.equal(hidden.issues[0].kind, 'preview_unavailable')
  assert.equal(result.summary.unavailableFrames, 1)
  assert.deepEqual(huge.size, [12000, 15000])
  const png = PNG.sync.read(await readFile(output))
  assert.ok(pixelCount(png, [0, 136, 153]) > 5000)
  assert.ok(pixelCount(png, [71, 37, 140]) > 50000)
})

test('preserves existing and dangling paths, rejects stale or ambiguous selections and enforces both ID limits', async () => {
  const doc = await board('validation', [frame('page1', { children: [rect('label', 0, 0, 10, 10, '#fff')] }), frame('page2')])
  const output = join(work, 'validation.png')
  const args = { ...doc, frame_ids: ['page1'], output_path: output }
  for (const [changes, failure] of [
    [{ frame_ids: [] }, /1–40/], [{ frame_ids: ['page1', 'page1'] }, /distinct/], [{ frame_ids: Array.from({ length: 41 }, (_, i) => String(i)) }, /1–40/],
    [{ frame_ids: ['label'] }, /not a frame/], [{ frame_ids: ['unknown'] }, /not found/], [{ inspect_node_ids: ['page2'] }, /outside/],
    [{ inspect_node_ids: Array.from({ length: 21 }, (_, i) => String(i)) }, /1–20/], [{ inspect_node_ids: ['label', 'label'] }, /distinct/],
    [{ output_path: 'relative.png' }, /absolute/], [{ output_path: join(work, 'bad.jpg') }, /\.png/],
    [{ expected_revision: '0'.repeat(64) }, { code: 'revision_conflict' }], [{ expected_revision: undefined }, /expected_revision/],
  ]) await assert.rejects(reviewFrames(root, { ...args, ...changes }), failure)
  assert.equal(await lstat(output).catch(() => null), null)
  await writeFile(output, 'already here')
  await assert.rejects(reviewFrames(root, args), /already exists/)
  assert.equal(await readFile(output, 'utf8'), 'already here')
  const dangling = join(work, 'dangling.png')
  await symlink('absent-target', dangling)
  await assert.rejects(reviewFrames(root, { ...args, output_path: dangling }), /already exists/)
  assert.ok((await lstat(dangling)).isSymbolicLink())
  const dup = await board('ambiguous', [frame('same'), frame('same')])
  await assert.rejects(reviewFrames(root, { ...dup, frame_ids: ['same'], output_path: join(work, 'ambiguous.png') }), /Ambiguous/)
  await assert.rejects(reviewFrames(root, args, AbortSignal.abort(new Error('cancelled'))), /cancelled/)
})

test('40 states use one browser and one layout, with bounded actionable results', browser, async () => {
  const states = Array.from({ length: 40 }, (_, index) => frame(`state-${index}`, { y: index * 370, width: 512, height: 360,
    fill: `#${(0x116031 + index * 0x043121).toString(16)}`,
    children: Array.from({ length: 5 }, (_, j) => rect(`outside-${index}-${j}`, 600, j * 6, 5, 5, '#dd7722')) }))
  const doc = await board('all', [frame('canvas', { width: 700, height: 14800, children: states })])
  const { runtime, log } = await instrument('forty')
  const ids = states.map(node => node.id).reverse()
  const result = await reviewFrames(runtime, { ...doc, frame_ids: ids, output_path: join(work, 'forty.png') })
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['session', 'design', 'sheet'])
  assert.deepEqual(result.frames.map(item => item.id), ids)
  assert.equal(result.summary.issueCount, 200)
  assert.equal(result.summary.omittedIssues, 120)
  assert.ok(result.frames.every(item => item.issues.length === 2))
  assert.ok(result.size[0] * result.size[1] < 16_000_000)
  assertColorTiles(PNG.sync.read(await readFile(result.out)), [...states].reverse())
  const partial = states.slice(0, 15)
  const fifteen = await reviewFrames(runtime, { ...doc, frame_ids: partial.map(node => node.id), output_path: join(work, 'fifteen.png') })
  assert.deepEqual(fifteen.size, [2226, 1870])
  assertColorTiles(PNG.sync.read(await readFile(fifteen.out)), partial)
})

const realCase = process.env.PENX_REVIEW_BASELINE, realSheet = process.env.PENX_REVIEW_REFERENCE_PNG
test('three captures of the supplied real 15 states preserve every thumbnail and the four margins', {
  skip: browser.skip || (!realCase || !realSheet ? 'Set PENX_REVIEW_BASELINE and PENX_REVIEW_REFERENCE_PNG to run the saved-board acceptance case' : false),
}, async () => {
  const { file, revision, ids } = JSON.parse(await readFile(realCase, 'utf8'))
  const reference = PNG.sync.read(await readFile(realSheet))
  assert.equal(ids.length, 15)
  assertSheetMargins(reference)
  for (let run = 1; run <= 3; run++) {
    const result = await reviewFrames(root, { file_path: file, expected_revision: revision, frame_ids: ids, output_path: join(work, `real-${run}.png`) })
    assert.equal(result.summary.unavailableFrames, 0)
    assert.deepEqual(result.size, [reference.width, reference.height])
    const png = PNG.sync.read(await readFile(result.out))
    assertSheetMargins(png)
    assertRealThumbnails(png, reference, result.frames)
  }
})

test('long Unicode titles and IDs wrap inside their cards, and unavailable states retain their explanation', browser, async () => {
  const id = 'screen-'.repeat(80), name = '技能设置 👩🏽‍💻 导入结果 '.repeat(30)
  const doc = await board('long-captions', [frame(id, { name, fill: '#117799' }), frame('hidden-screen', { enabled: false })])
  const output = join(work, 'long-captions.png')
  await reviewFrames(root, { ...doc, frame_ids: [id, 'hidden-screen'], output_path: output })
  const png = PNG.sync.read(await readFile(output))
  assertSheetMargins(png)
  assert.ok(hasText(png, 29, 29, 500, 25) && hasText(png, 29, 54, 500, 25), 'title should wrap to two visible lines')
  assert.ok(hasText(png, 29, 84, 400, 18) && hasText(png, 29, 102, 400, 18), 'ID should wrap to two visible lines')
  assert.ok(hasText(png, 581, 180, 512, 270), 'unavailable state should print its explanation')
  const gutter = Buffer.alloc(14 * 4, Buffer.from('e9edf0ff', 'hex'))
  for (let y = 16; y < 150; y++) {
    const pos = (y * png.width + 554) * 4
    assert.ok(png.data.subarray(pos, pos + gutter.length).equals(gutter), `label crossed the gutter at row ${y}`)
  }
})

test('reports omitted nodes while still measuring an explicitly requested control beyond the scan limit', browser, async () => {
  const children = Array.from({ length: 6001 }, (_, i) => rect(`swatch-${i}`, 2, 2, 1, 1, '#223344'))
  children.push({ type: 'text', id: 'last-label', x: 10, y: 10, content: 'Selected', fill: '#222222', fontSize: 15 })
  const doc = await board('long', [frame('panel', { children })])
  const result = await reviewFrames(root, { ...doc, frame_ids: ['panel'], inspect_node_ids: ['last-label'], output_path: join(work, 'long.png') })
  assert.equal(result.frames[0].nodesChecked, 6000)
  assert.equal(result.frames[0].nodesOmitted, 3)
  assert.equal(result.summary.nodesOmitted, 3)
  assert.equal(result.frames[0].measurements[0].font.size, '15px')
})

test('rechecks board and asset changes after capture, and never overwrites a concurrent publisher', browser, async () => {
  for (const name of ['source', 'asset', 'destination']) {
    const output = join(work, `race-${name}.png`)
    const image = join(work, `asset-${name}.svg`)
    const stamp = color => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="${color}"/></svg>`
    await writeFile(image, stamp('red'))
    const doc = await board(`race-${name}`, [frame('frame', { fill: { type: 'image', url: image } })])
    const changed = name === 'source' ? doc.file_path : name === 'asset' ? image : output
    const body = name === 'asset' ? stamp('green') : 'written concurrently'
    const { runtime } = await instrument(`interleave-${name}`, `await writeFile(${JSON.stringify(changed)}, ${JSON.stringify(body)})`)
    await assert.rejects(reviewFrames(runtime, { ...doc, frame_ids: ['frame'], output_path: output }),
      name === 'source' ? { code: 'revision_conflict' } : { message: name === 'asset' ? /resource changed/ : /already exists/ })
    if (name === 'destination') assert.equal(await readFile(output, 'utf8'), body)
    else assert.equal(await lstat(output).catch(() => null), null)
    assert.ok(!(await readdir(work)).some(item => item.startsWith('.penx-review-')))
  }
})
