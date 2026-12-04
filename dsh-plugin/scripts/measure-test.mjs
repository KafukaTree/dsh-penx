/**
 * Checks for the perception tools: find_nodes, measure_frame and inspect_style.
 * measure_frame and inspect_style need a local Chrome or Chromium.
 *
 *   node scripts/measure-test.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../../', import.meta.url))
const work = await realpath(await mkdtemp(join(tmpdir(), 'penx-measure-test-')))
after(() => rm(work, { recursive: true, force: true }))
const bundle = join(work, 'measure.mjs')
await build({ stdin: { contents: `export { measureFrame, inspectStyle } from '../src/render/measure';
  export { readTools } from '../src/mcp-read'; export { findChrome } from '../src/render/browser'`,
  resolveDir: import.meta.dirname }, bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle })
const { measureFrame, inspectStyle, readTools, findChrome } = await import(pathToFileURL(bundle))
const browser = { skip: await findChrome() ? false : 'Requires local Chrome or Chromium' }

const frame = (id, extra = {}) => ({ type: 'frame', id, name: id, ...extra })
const rect = (id, extra = {}) => ({ type: 'rectangle', id, name: id, ...extra })
const text = (id, extra = {}) => ({ type: 'text', id, name: id, ...extra })

const board = {
  version: '2.25',
  children: [frame('root', { width: 400, height: 300, layout: 'vertical', gap: 12, padding: 16, fill: '#ffffff', clip: true, children: [
    text('title', { content: 'Hello board', fontSize: 24, fontWeight: 700, fill: '#111111' }),
    frame('row', { layout: 'horizontal', gap: 8, width: 200, height: 40, children: [
      rect('a', { width: 40, height: 40, fill: '#4176e6', cornerRadius: 8 }),
      rect('b', { width: 40, height: 40, fill: '#4176e6', cornerRadius: 8 }),
    ] }),
    frame('clip', { layout: 'none', width: 60, height: 20, clip: true, children: [rect('over', { x: 0, y: 0, width: 120, height: 20, fill: '#000000' })] }),
    frame('stack', { layout: 'none', width: 100, height: 40, children: [
      rect('under', { x: 0, y: 0, width: 100, height: 40, fill: '#eeeeee' }),
      rect('above', { x: 10, y: 10, width: 50, height: 20, fill: '#333333' }),
    ] }),
    text('low', { content: 'Low contrast', fontSize: 14, fill: '#cccccc' }),
  ] })],
}

const contents = JSON.stringify(board)
const file = join(work, 'board.pen')
await writeFile(file, contents)
const revision = createHash('sha256').update(contents).digest('hex')
const target = { file_path: file, frame_id: 'root' }

test('find_nodes matches names, types and subtrees', async () => {
  const call = async () => null
  const byName = await readTools.find_nodes({ file_path: file, name: 'title' }, call)
  assert.equal(byName.count, 1)
  assert.equal(byName.nodes[0].id, 'title')
  assert.deepEqual(byName.nodes[0].path, ['root', 'title'])

  assert.equal((await readTools.find_nodes({ file_path: file, name: '*o*' }, call)).count, 5)
  assert.equal((await readTools.find_nodes({ file_path: file, name: 'row', exact: true }, call)).count, 1)
  assert.equal((await readTools.find_nodes({ file_path: file, name: 'ro*', exact: true }, call)).count, 0)
  assert.equal((await readTools.find_nodes({ file_path: file, type: 'text' }, call)).count, 2)
  assert.equal((await readTools.find_nodes({ file_path: file, within: 'row' }, call)).count, 3)
  assert.equal((await readTools.find_nodes({ file_path: file, within: 'row', type: 'rectangle' }, call)).count, 2)

  const limited = await readTools.find_nodes({ file_path: file, type: 'rectangle', limit: 2 }, call)
  assert.equal(limited.count, 2)
  assert.equal(limited.truncated, true)
  assert.equal((await readTools.find_nodes({ file_path: file, type: 'rectangle', limit: 5 }, call)).truncated, false)

  await assert.rejects(readTools.find_nodes({ file_path: file }, call), /Pass name, text, type, or within/)
  await assert.rejects(readTools.find_nodes({ file_path: file, name: 'x', limit: 900 }, call), /limit must be between 1 and 500/)
})

test('measure_frame reports geometry, relations and clipping', browser, async () => {
  const result = await measureFrame(root, { ...target, expected_revision: revision, detail: 'full' })
  assert.equal(result.ok, true)
  assert.equal(result.engine, 'css-preview')
  assert.deepEqual([result.frame.width, result.frame.height], [400, 300])
  assert.equal(result.nodesTotal, 11)
  assert.equal(result.nodesOmitted, 0)

  const nodes = new Map(result.nodes.map(node => [node.id, node]))
  assert.equal(nodes.get('root').parentId, null)
  assert.equal(nodes.get('title').parentId, 'root')
  assert.equal(nodes.get('title').depth, 1)
  assert.equal(nodes.get('a').parentId, 'row')
  assert.equal(nodes.get('a').depth, 2)
  // Padding moves the first child to the frame origin plus 16, and the vertical gap is 12.
  assert.equal(nodes.get('title').bounds.x, 16)
  assert.equal(nodes.get('title').bounds.y, 16)
  assert.equal(nodes.get('a').bounds.width, 40)
  assert.equal(nodes.get('a').bounds.y - nodes.get('title').bounds.y > 0, true)
  assert.equal(nodes.get('over').bounds.width, 120)

  const vertical = result.relations.gaps.filter(gap => gap.parentId === 'root' && gap.axis === 'y')
  assert.deepEqual(vertical.map(gap => gap.gap), [12, 12, 12, 12])
  const horizontal = result.relations.gaps.filter(gap => gap.parentId === 'row')
  assert.deepEqual(horizontal.map(gap => gap.gap), [8])
  assert.deepEqual(horizontal[0].between, ['a', 'b'])

  const clipped = result.relations.clipped.find(item => item.id === 'over')
  assert.equal(clipped.by, 'clip')
  assert.equal(clipped.overhang.right, 60)

  const shared = result.relations.alignments.find(item => item.axis === 'top' && item.nodes.includes('a') && item.nodes.includes('b'))
  assert.ok(shared, 'siblings on one row should share a top edge')
  assert.equal(result.relations.counts.overlaps, 0)
  assert.ok(result.relations.counts.containedPairs > 0, 'a layer stacked inside a sibling is containment, not a collision')
  assert.ok(nodes.get('above').paintOrder > nodes.get('under').paintOrder)

  const scoped = await measureFrame(root, { ...target, node_ids: ['title', 'missing'] })
  assert.deepEqual(scoped.nodes.map(node => node.id), ['title'])
  assert.deepEqual(scoped.missing, ['missing'])
  assert.ok(scoped.nodes[0].font.renderedFonts.length > 0, 'explicit node IDs should retain the complete font report')
  assert.equal(scoped.distance, undefined)

  const limited = await measureFrame(root, { ...target, limit: 2 })
  assert.equal(limited.nodes.length, 2)
  assert.equal(limited.nodesOmitted, 9)
  assert.deepEqual(limited.nodes.map(node => Object.keys(node)), [['id', 'name', 'type', 'bounds'], ['id', 'name', 'type', 'bounds']])
  assert.deepEqual(limited.page, { offset: 0, limit: 2, nextOffset: 2 })
  assert.deepEqual(limited.relations.counts, result.relations.counts, 'the node page does not limit frame relationships')
  assert.deepEqual((await measureFrame(root, { ...target, offset: 2, limit: 2 })).nodes.map(node => node.id), ['row', 'a'])
  assert.deepEqual((await measureFrame(root, { ...target, offset: 11, limit: 2 })).page, { offset: 11, limit: 2, nextOffset: null })
  assert.deepEqual((await measureFrame(root, { ...target, offset: 2, limit: 2, detail: 'full' })).nodes.map(node => node.id), ['row', 'a'])

  const nested = await measureFrame(root, { ...target, node_ids: ['root', 'over'] })
  assert.deepEqual(nested.nodes.map(node => node.id), ['root', 'over'])
  assert.equal(nested.relations.counts.containedPairs, 0)
  assert.deepEqual(nested.relations.clipped, [clipped])

  await assert.rejects(measureFrame(root, { ...target, expected_revision: '0'.repeat(64) }), error => error.code === 'revision_conflict')
  await assert.rejects(measureFrame(root, { file_path: file, frame_id: 'title' }), /is not a frame/)
  await assert.rejects(measureFrame(root, { file_path: file, frame_id: 'nope' }), /Node ID not found/)
  await assert.rejects(measureFrame(root, { ...target, detail: 'unexpected' }), /detail must be/)
  await assert.rejects(measureFrame(root, { ...target, offset: -1 }), /offset must be/)
  await assert.rejects(measureFrame(root, { ...target, offset: 1, node_ids: ['a'] }), /offset is only available/)
})

test('inspect_style aggregates colors, type, spacing and contrast', browser, async () => {
  const report = await inspectStyle(root, { ...target, expected_revision: revision })
  assert.equal(report.target.nodeId, 'root')
  assert.equal(report.target.nodes, 11)

  const textColors = report.colors.text.map(item => item.value)
  assert.ok(textColors.includes('#111111'))
  assert.ok(textColors.includes('#cccccc'))
  assert.equal(report.colors.text.find(item => item.value === '#cccccc').count, 1)
  const fills = report.colors.fill.map(item => item.value)
  assert.ok(fills.includes('#ffffff'))
  assert.ok(fills.includes('#4176e6'))
  assert.equal(report.colors.fill.find(item => item.value === '#4176e6').count, 2)

  assert.ok(report.fonts.some(item => item.size === '24px' && item.weight === '700'))
  assert.ok(report.fonts.every(item => item.family.length > 0))
  assert.deepEqual(report.radii.map(item => item.value), ['8px'])
  assert.deepEqual(report.spacing.gap.map(item => item.value).sort(), ['12px', '8px'].sort())
  assert.deepEqual(report.spacing.padding.map(item => item.value), ['16px'])

  assert.equal(report.contrast.checked, 2)
  assert.equal(report.contrast.failingCount, 1)
  assert.equal(report.contrast.failing[0].id, 'low')
  assert.equal(report.contrast.failing[0].required, 4.5)
  assert.equal(report.contrast.failing[0].background, '#ffffff')
  assert.ok(report.contrast.failing[0].ratio < 4.5)

  const subtree = await inspectStyle(root, { ...target, node_id: 'row' })
  assert.equal(subtree.target.nodes, 3)
  assert.deepEqual(subtree.colors.text, [])
  assert.deepEqual(subtree.colors.fill.map(item => item.value), ['#4176e6'])

  await assert.rejects(inspectStyle(root, { ...target, node_id: 'missing' }), /was not rendered inside frame/)
})

test('a contrast ratio just under the WCAG threshold still fails', browser, async () => {
  const file = join(work, 'threshold.pen')
  await writeFile(file, JSON.stringify({ version: '2.25', children: [frame('root', { width: 200, height: 32,
    fill: '#ffffff', children: [text('almost', { content: 'Borderline', fontSize: 14, fill: '#707972' })] })] }))
  const { contrast } = await inspectStyle(root, { file_path: file, frame_id: 'root' })
  assert.equal(contrast.failingCount, 1)
  assert.ok(contrast.worst > 4.499 && contrast.worst < 4.5)
  assert.equal(contrast.failing[0].ratio, contrast.worst)
})

test('a filtered row reports gaps only for consecutive rendered siblings', browser, async () => {
  const file = join(work, 'gaps.pen')
  await writeFile(file, JSON.stringify({ version: '2.25', children: [frame('root', {
    width: 400, height: 120, children: [frame('row', { layout: 'horizontal', width: 180, height: 40, gap: 8, children: [
      rect('a', { width: 40, height: 40 }),
      rect('disabled', { width: 40, height: 40, enabled: false }),
      rect('b', { width: 40, height: 40 }),
      rect('c', { width: 40, height: 40 }),
    ] })],
  })] }))
  const target = { file_path: file, frame_id: 'root' }
  const expected = [{ parentId: 'row', axis: 'x', between: ['a', 'b'], gap: 8 }]
  const withParent = await measureFrame(root, { ...target, node_ids: ['b', 'row', 'a'] })
  const withoutParent = await measureFrame(root, { ...target, node_ids: ['b', 'a'] })
  assert.deepEqual(withParent.nodes.map(node => node.id), ['row', 'a', 'b'])
  assert.deepEqual(withoutParent.nodes.map(node => node.id), ['a', 'b'])
  assert.deepEqual(withParent.relations.gaps, expected)
  assert.deepEqual(withoutParent.relations.gaps, expected)
  assert.equal(withoutParent.nodesTotal, 5)
  assert.equal(withoutParent.nodesOmitted, 0)
  assert.deepEqual(withoutParent.missing, [])
  assert.deepEqual(withoutParent.distance, { between: ['b', 'a'], horizontal: 8, vertical: 0, euclidean: 8, centerOffset: { x: -48, y: 0 } })

  const separated = await measureFrame(root, { ...target, node_ids: ['a', 'c'] })
  assert.deepEqual(separated.relations.gaps, [])

  const limited = await measureFrame(root, { ...target, node_ids: ['c', 'a', 'b', 'disabled'], limit: 2 })
  assert.deepEqual(limited.nodes.map(node => node.id), ['a', 'b'])
  assert.deepEqual(limited.relations.gaps, expected)
  assert.equal(limited.nodesOmitted, 1)
  assert.deepEqual(limited.missing, ['c', 'disabled'])
})

test('style contrast uses the rendered paint chain for every reporting scope', browser, async () => {
  const file = join(work, 'contrast.pen')
  const label = (id, fill = '#000000') => text(id, { content: id, fontSize: 14, fill })
  await writeFile(file, JSON.stringify({ version: '2.25', children: [frame('root', {
    width: 400, height: 300, layout: 'vertical', fill: '#ffffff', children: [
      frame('gradient', { width: 220, height: 50, fill: { type: 'gradient', colors: [
        { color: '#ffffff', position: 0 }, { color: '#111111', position: 1 },
      ] }, children: [frame('nested', { width: 200, height: 40, children: [
        label('gradientText'), frame('solid', { width: 60, height: 35, fill: '#ffffff', children: [label('solidText')] }),
      ] })] }),
      label('alphaText', '#00000066'),
      frame('opacityFrame', { width: 200, height: 40, opacity: 0.9, children: [
        frame('opaqueChild', { width: 200, height: 30, fill: '#ffffff', children: [label('frameOpacityText')] }),
      ] }),
      { type: 'group', id: 'opacityGroup', opacity: 0.9, children: [label('groupOpacityText')] },
    ],
  })] }))
  const target = { file_path: file, frame_id: 'root' }
  const report = await inspectStyle(root, target)
  assert.equal(report.contrast.checked, 2)
  assert.equal(report.contrast.unknown, 3)
  assert.deepEqual(report.contrast.failing, [{ id: 'alphaText', color: 'rgba(0, 0, 0, 0.4)',
    background: '#ffffff', ratio: 2.85, required: 4.5, large: false }])

  const scoped = await inspectStyle(root, { ...target, node_id: 'alphaText' })
  assert.deepEqual(scoped.target, { nodeId: 'alphaText', nodes: 1, nodesOmitted: 0 })
  assert.equal(scoped.node.color, 'rgba(0, 0, 0, 0.4)')
  assert.ok(scoped.node.font.renderedFonts.length > 0)
  assert.deepEqual(scoped.colors.fill, [])
  assert.deepEqual(scoped.contrast.failing, report.contrast.failing)
  assert.equal(scoped.contrast.worst, 2.85)

  const unknown = { checked: 0, unknown: 1, failingCount: 0, failing: [], worst: null }
  assert.deepEqual((await inspectStyle(root, { ...target, node_id: 'gradientText' })).contrast, unknown)
  assert.deepEqual((await inspectStyle(root, { ...target, node_id: 'frameOpacityText' })).contrast, unknown)
  assert.deepEqual((await inspectStyle(root, { ...target, node_id: 'groupOpacityText' })).contrast, unknown)
  const nested = await inspectStyle(root, { ...target, frame_id: 'nested' })
  assert.deepEqual(nested.contrast, { checked: 1, unknown: 1, failingCount: 0, failing: [], worst: 21 })
  assert.deepEqual((await inspectStyle(root, { ...target, frame_id: 'nested', node_id: 'gradientText' })).contrast, unknown)
})

test('style reports can select a subtree after the whole-frame limit', browser, async () => {
  const file = join(work, 'style-limit.pen')
  const earlierNodes = Array.from({ length: 2000 }, (_, index) => rect(`r${index}`, { width: 1, height: 1 }))
  await writeFile(file, JSON.stringify({ version: '2.25', children: [frame('root', {
    width: 120, height: 32, layout: 'none', fill: '#334455', children: [
      ...earlierNodes, text('last', { content: 'Last', fontSize: 14, fill: '#ffffff' }),
    ],
  })] }))
  const target = { file_path: file, frame_id: 'root' }
  const full = await inspectStyle(root, target)
  assert.deepEqual(full.target, { nodeId: 'root', nodes: 2000, nodesOmitted: 2 })
  assert.equal(full.contrast.checked, 0)

  const scoped = await inspectStyle(root, { ...target, node_id: 'last' })
  assert.deepEqual(scoped.target, { nodeId: 'last', nodes: 1, nodesOmitted: 0 })
  assert.equal(scoped.contrast.checked, 1)
  assert.equal(scoped.contrast.worst, 10.01)

  const lastPage = await measureFrame(root, { ...target, offset: 2000, limit: 10 })
  assert.deepEqual(lastPage.nodes.map(node => node.id), ['r1999', 'last'])
  assert.equal(lastPage.nodesTotal, 2002)
  assert.equal(lastPage.relations.nodesConsidered, 2000)
  assert.equal(lastPage.page.nextOffset, null)
})

test('distance compares CSS rectangles across parents, including qualified instance layers', browser, async () => {
  const file = join(work, 'distance.pen')
  const block = (id, x, y, width = 20, height = 20) => rect(id, { x, y, width, height })
  const container = (id, x, y, children) => frame(id, { x, y, width: 100, height: 100, layout: 'none', children })
  const component = container('reusable', 400, 0, [block('inner', -4, 0)])
  component.reusable = true
  await writeFile(file, JSON.stringify({ version: '2.25', children: [container('root', 0, 0, [
    container('firstParent', -40, -20, [block('first', 10, 10), block('inside', 14, 14, 3, 3)]),
    container('secondParent', 0, 0, [block('diagonal', 5, 15), block('touching', -10, 8), block('intersecting', -15, 8), block('above', -25, -40)]),
    { type: 'ref', id: 'instance', ref: 'reusable', x: 0, y: -10 },
    block('fractionA', 10.015625, 50, 10.015625), block('fractionB', 28.03125, 50),
  ]), component] }))
  const target = { file_path: file, frame_id: 'root' }
  const cases = [
    ['first', 'diagonal', 15, 5, 15.81, { x: 35, y: 25 }],
    ['diagonal', 'first', 15, 5, 15.81, { x: -35, y: -25 }],
    ['first', 'touching', 0, 0, 0, { x: 20, y: 18 }],
    ['first', 'intersecting', 0, 0, 0, { x: 15, y: 18 }],
    ['first', 'inside', 0, 0, 0, { x: -4.5, y: -4.5 }],
    ['first', 'above', 0, 10, 10, { x: 5, y: -30 }],
    ['first', 'instance/inner', 6, 0, 6, { x: 26, y: 0 }],
  ]
  for (const [first, second, horizontal, vertical, euclidean, centerOffset] of cases) {
    const result = await measureFrame(root, { ...target, node_ids: [first, second] })
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.distance, { between: [first, second], horizontal, vertical, euclidean, centerOffset })
    assert.deepEqual(result.nodes.find(node => node.id === 'first').bounds, { x: -30, y: -10, width: 20, height: 20 })
  }
  const qualified = await inspectStyle(root, { ...target, node_id: 'instance/inner' })
  assert.equal(qualified.node.name, 'inner')
  assert.equal(qualified.node.id, 'instance/inner')

  // Chromium's fractional positions should only be rounded after measuring the edge gap.
  const fraction = await measureFrame(root, { ...target, node_ids: ['fractionA', 'fractionB'] })
  assert.equal(fraction.nodes[0].bounds.x, 10.02)
  assert.equal(fraction.nodes[0].bounds.width, 10.02)
  assert.equal(fraction.distance.horizontal, 8)
  const oneRow = await measureFrame(root, { ...target, node_ids: ['fractionA', 'fractionB'], limit: 1 })
  assert.equal(oneRow.nodes.length, 1)
  assert.deepEqual(oneRow.missing, ['fractionB'])
  assert.deepEqual(oneRow.distance, fraction.distance)
})

function assertBounded(result) {
  const serialized = JSON.stringify(result)
  assert.ok(serialized.length < 8192, `Expected <8192 UTF-16 units, got ${serialized.length}`)
  assert.deepEqual(JSON.parse(serialized), result)
  return serialized.length
}

test('default whole-frame summaries stay bounded without cutting JSON or losing statistics', browser, async () => {
  const file = join(work, 'busy.pen')
  const labels = Array.from({ length: 105 }, (_, index) => text(`alt/label_${index}`, {
    x: index, y: index * 2, name: '测😀'.repeat(100), content: `Example ${index}`.repeat(40), fontSize: 10 + (index % 20),
    fill: `#${(0x999999 + index * 63).toString(16)}`,
  }))
  await writeFile(file, JSON.stringify({ version: '2.25', children: [frame('root', {
    name: '测😀'.repeat(6000), width: 600, height: 400, layout: 'none', children: labels,
  })] }))
  const target = { file_path: file, frame_id: 'root' }
  const summary = await measureFrame(root, target)
  assertBounded(summary)
  assert.equal(summary.nodesTotal, labels.length + 1)
  assert.ok(summary.relations.counts.overlaps > summary.relations.overlaps.length)
  assert.ok(summary.relations.overlaps.length > 0)
  assert.ok(summary.page.nextOffset > 1)
  const IDs = summary.nodes.map(item => item.id)
  let nextOffset = summary.page.nextOffset
  while (nextOffset !== null) {
    const page = await measureFrame(root, { ...target, expected_revision: summary.revision, offset: nextOffset })
    assertBounded(page)
    assert.deepEqual(page.relations.counts, summary.relations.counts)
    IDs.push(...page.nodes.map(item => item.id))
    nextOffset = page.page.nextOffset
  }
  assert.deepEqual(IDs, ['root', ...labels.map(item => item.id)])

  const style = await inspectStyle(root, target)
  assertBounded(style)
  const full = await inspectStyle(root, { ...target, detail: 'full' })
  assertBounded(full)
  assert.equal(full.counts.colors.text, labels.length)
  assert.ok(full.omitted.colors > 0, 'a capped list must report what it dropped')
  assert.equal(style.contrast.checked, labels.length)
  assert.equal(style.contrast.failingCount, full.contrast.failingCount)
  assert.equal(style.contrast.worst, full.contrast.worst)
  assert.equal(style.counts.colors.text, full.counts.colors.text)
  assert.ok(style.colors.text.length > 0 && style.colors.text.length <= full.colors.text.length)
  assert.equal((await inspectStyle(root, { ...target, node_id: labels[0].id })).node.name, labels[0].name)
})

const realBoard = process.env.PENX_MEASURE_TEST_BOARD
test('optional real DeepSeek draft regression uses the saved CSS geometry and bounded JSON', {
  skip: browser.skip || (!realBoard && 'Set PENX_MEASURE_TEST_BOARD to a read-only path to the DeepSeek draft'),
}, async t => {
  const target = { file_path: realBoard, frame_id: 'O1tdbw' }
  const index = await measureFrame(root, target)
  const style = await inspectStyle(root, { ...target, expected_revision: index.revision })
  t.diagnostic(`O1tdbw defaults: ${assertBounded(index)} UTF-16 units for measure (${index.nodes.length}/${index.nodesTotal} nodes), ${assertBounded(style)} for style`)
  for (const [ids, expected] of [[['umAfH', 'unu9Z'], 54], [['byaxN', 'nDnDM'], 8]]) {
    const pair = await measureFrame(root, { ...target, expected_revision: index.revision, node_ids: ids })
    assert.deepEqual(pair.missing, [])
    assert.deepEqual(pair.distance.between, ids)
    assert.equal(pair.nodes.length, 2)
    assert.deepEqual([pair.distance.horizontal, pair.distance.vertical, pair.distance.euclidean], [expected, 0, expected])
    if (expected === 8) assert.ok(pair.relations.gaps.some(gap => gap.axis === 'x' && gap.gap === expected))
    t.diagnostic(JSON.stringify({ distance: pair.distance, gaps: pair.relations.gaps }))
  }
})
