import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { PNG } from 'pngjs'
import { resolvePenProcess } from './runtime-paths.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const root = fileURLToPath(new URL('../../', import.meta.url))
const work = await realpath(await mkdtemp(join(tmpdir(), 'penx-design-pages-')))
after(() => rm(work, { recursive: true, force: true }))
process.env.PENX_WORKSPACE_STATE_DIR = join(work, 'state')
const entry = join(work, 'source.mjs')
await build({
  stdin: { resolveDir: project, contents: [
    'export {createDesign, applyBatch, lintDesign} from "./src/operations"',
    'export {inspectDocument} from "./src/design/validation"',
    'export {historyFolder, revisionOf} from "./src/mcp-document"',
    'export {trackHistory} from "./src/design-storage"',
    'export {projectPageDocument, layoutPageCanvases} from "./src/design/pages"',
    'export {readTools} from "./src/mcp-read"',
    'export {RenderDocument} from "./src/render/html/source"',
    'export {nativeExport} from "./src/render/native"',
    'export {renderHtml} from "./src/render/html"',
    'export {render, renderFrame} from "./src/render/index"',
    'export {findChrome} from "./src/render/browser"',
  ].join('\n') },
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: entry,
})
const { createDesign, applyBatch, lintDesign, inspectDocument, historyFolder, revisionOf, trackHistory,
  projectPageDocument, layoutPageCanvases, readTools, RenderDocument, nativeExport, renderHtml, render, renderFrame, findChrome } = await import(pathToFileURL(entry))
const native = { skip: await resolvePenProcess().then(() => false, () => 'requires the official pen CLI') }
const chromium = { skip: await findChrome() ? false : 'requires a local Chromium installation' }
const rectangle = (id, x, y, width, height, fill) => ({ id, type: 'rectangle', x, y, width, height, fill })
const page = (id, children) => ({ id, type: 'page', ...(children && { children }) })
const paged = (...pages) => ({ version: '2.26', children: pages })
const batch = (file, revision, operations, extra = {}) => applyBatch({
  file_path: file, expected_revision: revision, operations, document_wide: true, ...extra,
})

test('new paged boards support added pages, frame moves, scoped edits, and stale revisions', async () => {
  const file = join(work, 'mutations.pen')
  const created = await createDesign({ file_path: file, page_name: 'First page', name: 'Artboard' })
  const original = await readFile(file)
  assert.equal(JSON.parse(original).children[0].id, created.pageId)
  assert.equal(JSON.parse(original).children[0].children[0].id, created.rootId)
  await trackHistory(file)
  const ops = [
    { op: 'add', as: 'second', node: { type: 'page', name: 'Second page' } },
    { op: 'add', parent: '@second', node: { id: 'badge', type: 'frame', width: 16, height: 16, reusable: true } },
    { op: 'add', parent: created.rootId, node: { id: 'instance', type: 'ref', ref: 'badge' } },
    { op: 'move', id: created.rootId, parent: '@second', index: 0 },
    { op: 'move', id: '@second', parent: null, index: 0 },
  ]
  const dry = await batch(file, created.revision, ops, { dry_run: true })
  assert.equal(dry.diskState, 'dry_run')
  assert.deepEqual(await readFile(file), original)
  const saved = await batch(file, created.revision, ops)
  const next = JSON.parse(await readFile(file))
  assert.equal(saved.revision, revisionOf(await readFile(file)))
  assert.deepEqual(await readFile(join(historyFolder(file), `${created.revision}.pen`)), original)
  assert.deepEqual(next.children.map(p => p.id), [saved.results[0].id, created.pageId])
  assert.deepEqual(next.children[0].children.map(n => n.id), [created.rootId, 'badge'])
  assert.deepEqual(next.children[1].children, [])
  assert.equal((await lintDesign({ file_path: file })).ok, true)
  await assert.rejects(batch(file, created.revision, ops), /revision_conflict/u)
  const moved = await batch(file, saved.revision, [{ op: 'move', id: 'badge', parent: created.pageId }])
  assert.equal((await lintDesign({ file_path: file })).ok, true)
  await assert.rejects(batch(file, moved.revision, [{ op: 'move', id: created.rootId, parent: created.pageId }],
    { document_wide: false, frame_id: created.rootId }), /outside frame/u)
  const scoped = await batch(file, moved.revision, [{ op: 'update', id: 'instance', set: { name: 'Cross-page' } }],
    { document_wide: false, frame_id: created.rootId })
  assert.equal(scoped.applied, 1)
  assert.equal((await lintDesign({ file_path: file })).ok, true)
})

test('illegal page placement and dangling refs reject the entire batch without changing history', async () => {
  const file = join(work, 'integrity.pen')
  const base = paged(page('p1', [{ id: 'frame', type: 'frame', children: [rectangle('shape', 0, 0, 2, 3, '#ff0000')] }]),
    page('p2', [{ id: 'ref', type: 'ref', ref: 'shape' }]))
  const bytes = Buffer.from(JSON.stringify(base))
  await writeFile(file, bytes)
  await trackHistory(file)
  const rev = revisionOf(bytes)
  const history = await readdir(historyFolder(file))
  for (const [operations, failure] of [
    [[{ op: 'add', parent: 'p1', node: page('nested') }], /direct child/u],
    [[{ op: 'move', id: 'p2', parent: 'frame' }], /direct child/u],
    [[{ op: 'move', id: 'frame', parent: null }], /only contain pages/u],
    [[{ op: 'add', node: { id: 'oops', type: 'frame' } }], /only contain pages/u],
    [[{ op: 'add', parent: 'p1', node: { id: 'new', type: 'frame', children: [page('nested')] } }], /direct child/u],
    [[{ op: 'update', id: 'frame', set: { type: 'page' } }], /direct child/u],
    [[{ op: 'update', id: 'ref', set: { ref: 'p1' } }], /page cannot be a ref target/u],
    [[{ op: 'delete', id: 'p1' }], /ref target missing/u],
    [[{ op: 'delete', id: 'p1' }, { op: 'delete', id: 'p2' }], /at least one page/u],
    [[{ op: 'add', parent: 'p2', node: { id: 'shape', type: 'group' } }], /duplicate node id/u],
    [[{ op: 'move', id: 'p1', parent: 'frame' }], /descendants/u],
  ]) {
    await assert.rejects(batch(file, rev, [{ op: 'update', id: 'frame', set: { name: 'Tentative' } }, ...operations]), failure)
    assert.deepEqual(await readFile(file), bytes)
    assert.deepEqual(await readdir(historyFolder(file)), history)
  }
  for (const bad of [paged(), paged(page('p', null), page('p')), paged(page('p', [page('p2')]))]) {
    assert.ok(inspectDocument(bad).errors.length)
  }
  assert.equal(inspectDocument(paged(page('empty'))).errors.length, 0)
  const repaired = await batch(file, rev, [{ op: 'delete', id: 'p1' }, { op: 'delete', id: 'ref' }])
  assert.equal(repaired.applied, 2)
  assert.equal((await lintDesign({ file_path: file })).ok, true)
})

test('2.25 stays the default and pre-2.25 legacy containers keep their existing behavior', async () => {
  const file = join(work, 'old-default.pen')
  const created = await createDesign({ file_path: file, name: 'Canvas' })
  const bytes = await readFile(file)
  const old = JSON.parse(bytes)
  assert.equal(old.version, '2.25')
  assert.equal(old.children[0].type, 'frame')
  await assert.rejects(batch(file, created.revision, [{ op: 'add', node: page('illegal') }]), /unknown type/u)
  assert.deepEqual(await readFile(file), bytes)
  for (const version of ['2.24', '2.25']) {
    const nodes = [{ id: 'a', type: 'rectangle' }, { id: 'b', type: 'ref', ref: 'a', children: [] }]
    assert.equal(inspectDocument({ version, children: nodes }).errors.length, version === '2.24' ? 0 : 1)
    assert.ok(inspectDocument({ version, children: [page('illegal')] }).errors.some(e => e.issue.includes('unknown type')))
    assert.equal(inspectDocument({ version, children: [] }).errors.length, 0)
  }
})

test('find_nodes paginates in matching order, not raw traversal order', async () => {
  const file = join(work, 'find-pages.pen')
  const hits = Array.from({ length: 41 }, (_, i) => ({ id: `hit-${i}`, name: `Hit ${i}`, type: 'text', content: 'Exact text' }))
  const nested = hits.flatMap((hit, i) => [{ id: `non-match-${i}`, type: 'text', content: 'Other text' }, hit])
  const contents = Buffer.from(JSON.stringify(paged(page('page', [
    { id: 'results', name: 'Results', type: 'frame', children: nested },
    { id: 'outside', type: 'text', content: 'Exact text' },
  ]))))
  await writeFile(file, contents)
  const search = input => readTools.find_nodes({ file_path: file, text: 'Exact text', name: 'Hit *', type: 'text', within: 'results', ...input })
  let offset = 0
  for (const count of [20, 20, 1]) {
    const result = await search({ offset })
    const hasMore = offset + count < hits.length
    assert.equal(result.count, count)
    assert.equal(result.offset, offset)
    assert.equal(result.revision, revisionOf(contents))
    assert.equal(result.hasMore, hasMore)
    assert.equal(result.truncated, hasMore)
    assert.equal(result.nextOffset, hasMore ? offset + count : null)
    assert.deepEqual(result.nodes.map(item => item.id), hits.slice(offset, offset + count).map(item => item.id))
    assert.deepEqual(result.nodes[0].path, ['page', 'results', `hit-${offset}`])
    assert.equal(result.nodes[0].textPreview, 'Exact text')
    offset = result.nextOffset
  }
  const explicit = await search({ limit: 50 })
  assert.equal(explicit.count, hits.length)
  assert.equal(explicit.nextOffset, null)
  assert.equal((await search({ expected_revision: explicit.revision, offset: 20 })).nodes[0].id, 'hit-20')
  await assert.rejects(search({ expected_revision: '0'.repeat(64), offset: 20 }), error => error.code === 'revision_conflict')
  const full = await search({ limit: 1, offset: 1, detail: 'full' })
  assert.deepEqual(full.nodes[0].path, [
    { id: 'page', name: null, type: 'page' },
    { id: 'results', name: 'Results', type: 'frame' },
    { id: 'hit-1', name: 'Hit 1', type: 'text' },
  ])
  assert.equal(full.nextOffset, 2)
  for (const offset of [hits.length, hits.length + 1, Number.MAX_SAFE_INTEGER]) {
    const result = await search({ offset })
    assert.equal(result.count, 0)
    assert.equal(result.hasMore, false)
    assert.equal(result.truncated, false)
    assert.equal(result.nextOffset, null)
  }
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '0', null]) {
    await assert.rejects(search({ offset }), /offset must be a non-negative safe integer/u)
  }
  for (const limit of [0, -1, 0.5, 501, '20', null]) {
    await assert.rejects(search({ limit }), /limit must be between 1 and 500/u)
  }
  await assert.rejects(search({ detail: 'bad' }), /detail must be summary or full/u)
})

test('find_nodes fits serialized JSON despite escaping and deep ancestry without losing matches', async () => {
  const file = join(work, 'find-deep.pen')
  const name = '\u0000"\\😺'.repeat(4000)
  const content = 'needle' + '\u0000\n\\😺'.repeat(1000)
  const nodes = Array.from({ length: 19 }, (_, i) => ({ id: `row-${i}`, type: 'text', name, content }))
  const deep = { id: 'deep', type: 'text', name, content }
  const longId = 'oversize\u0000'.repeat(2000)
  const unusual = { id: longId, type: 'text', name: 'long id', content }
  let branch = deep
  for (let i = 0; i < 200; i++) branch = { id: `parent-${i}-` + 'x'.repeat(40), type: 'group', children: [branch] }
  const data = paged(page('deep-page', [...nodes.slice(0, 9), branch, unusual, ...nodes.slice(9)]))
  await writeFile(file, JSON.stringify(data))
  const search = input => readTools.find_nodes({ file_path: file, text: 'needle', ...input })
  const found = []
  for (let offset = 0; offset !== null;) {
    const result = await search({ limit: 50, offset })
    const serialized = JSON.stringify(result)
    assert.ok(serialized.length < 8192, `received ${serialized.length} UTF-16 units`)
    assert.deepEqual(JSON.parse(serialized), result)
    assert.ok(result.count > 0)
    assert.equal(result.hasMore, found.length + result.count < nodes.length + 2)
    assert.equal(result.nextOffset, result.hasMore ? offset + result.count : null)
    assert.equal(result.truncated, result.hasMore)
    found.push(...result.nodes)
    offset = result.nextOffset
  }
  assert.deepEqual(found.map(hit => hit.id), [...nodes.slice(0, 9).map(n => n.id), 'deep', null, ...nodes.slice(9).map(n => n.id)])
  const searchHit = found[9]
  assert.equal(searchHit.path[0], 'deep-page')
  assert.equal(searchHit.path.at(-1), 'deep')
  assert.equal(searchHit.pathOmitted, 202 - searchHit.path.length)
  assert.equal(searchHit.nameTruncated, true)
  assert.ok(searchHit.name.length <= 160)
  assert.match(searchHit.textPreview, /^needle/u)
  assert.equal(found[10].idOmitted, true)
  const full = await search({ limit: 2, offset: 9, detail: 'full' })
  assert.equal(full.nodes[0].name, name)
  assert.equal(full.nodes[0].path.length, 202)
  assert.equal(full.nodes[0].path.at(-1).id, 'deep')
  assert.equal(full.nodes[1].id, longId)
  assert.equal(full.nextOffset, 11)
})

const kit = join(work, 'local resources', 'library')
await mkdir(kit, { recursive: true })
const blue = new PNG({ width: 1, height: 1 })
blue.data.set([0, 0, 255, 255])
await writeFile(join(kit, 'blue chip.png'), PNG.sync.write(blue))
const image = { type: 'image', url: './blue chip.png', mode: 'cover' }
const library = join(kit, 'colors.lib.pen')
await writeFile(library, JSON.stringify(paged(page('libraryPage', [
  { ...rectangle('blueChip', 260, 70, 12, 10, image), reusable: true },
]))))
const data = { ...paged(
  page('p1', [{ type: 'frame', id: 'penx-pages', x: -45, y: 140, layout: 'horizontal', width: 24, height: 10,
    reusable: true, children: [rectangle('red', 0, 0, 12, 10, '$tone'), { type: 'ref', id: 'external', ref: 'kit:blueChip' }] },
  rectangle('marker', -15, 140, 3, 10, '#00ff00')]),
  page('p2', [{ type: 'ref', id: 'copy', ref: 'penx-pages', x: 370, y: -60, descendants: { red: { fill: '#ffff00' } } }]),
), variables: { tone: { type: 'color', value: '#ff0000' } }, imports: { kit: './local resources/library/colors.lib.pen' } }
const board = join(work, 'colors.pen')
const bytes = Buffer.from(JSON.stringify(data, null, 2))
await writeFile(board, bytes)

test('projection preserves drawable IDs, variables, asset paths, overrides and local coordinates', () => {
  const legacy = projectPageDocument(data)
  assert.equal(legacy.version, '2.25')
  assert.notEqual(legacy.children[0].id, 'penx-pages')
  assert.deepEqual(legacy.children[0].children.map(node => node.children), data.children.map(p => p.children))
  assert.deepEqual(legacy.variables, data.variables)
  assert.deepEqual(legacy.imports, data.imports)
  assert.equal(inspectDocument(legacy).errors.length, 0)
  assert.equal(JSON.stringify(data, null, 2), bytes.toString())
  const preview = renderHtml(root, data, board)
  assert.deepEqual(preview.size, [33, 52])
  assert.deepEqual(renderHtml(root, data, board, { id: 'p2' }).size, [24, 10])
  const empty = renderHtml(root, paged(page('blank')), board)
  assert.deepEqual(empty.size, [1, 1])
  assert.doesNotMatch(empty.html, /page:|dashed/u)
  const imported = { ...paged(page('only', [{ id: 'use', type: 'ref', ref: 'kit:blueChip', x: 500, y: 400 }])), imports: data.imports }
  assert.deepEqual(renderHtml(root, imported, board).size, [12, 10])
  const rotated = paged(page('p', [{ ...rectangle('r', -50, 110, 10, 20, '#ff0000'), rotation: 90 }]))
  assert.deepEqual(renderHtml(root, rotated, board).size, [20, 10])
  const bound = { ...paged(page('theme', [{ ...rectangle('resolved', 0, 0, '$alias', 10, '#ffffff'), theme: { mode: 'wide' } }])),
    variables: { alias: { type: 'number', value: '$width' }, width: { type: 'number', value: [{ value: 8 }, { value: 12, theme: { mode: 'wide' } }] } } }
  assert.deepEqual(renderHtml(root, bound, board).size, [12, 10])
  const positioned = { ...bound, children: [page('positions', [rectangle('origin', 0, 0, 5, 5, '#111111'),
    { ...rectangle('offset', '$alias', '$width', 10, 10, '#222222'), theme: { mode: 'wide' } }])] }
  const layout = layoutPageCanvases(positioned, undefined, new RenderDocument(positioned, board))
  assert.deepEqual(layout.roots.map(({ x, y }) => [x, y]), [[0, 0], [12, 12]])
  assert.deepEqual(layout.size, [22, 22])
})

function colorAt(png, x, y) {
  const i = (png.width * y + x) * 4
  return [...png.data.subarray(i, i + 4)]
}

function compareSheet(png) {
  assert.deepEqual([png.width, png.height], [33, 52])
  assert.deepEqual(colorAt(png, 3, 3), [255, 0, 0, 255])
  assert.deepEqual(colorAt(png, 14, 3), [0, 0, 255, 255])
  assert.deepEqual(colorAt(png, 31, 3), [0, 255, 0, 255])
  assert.deepEqual(colorAt(png, 3, 45), [255, 255, 0, 255])
  assert.deepEqual(colorAt(png, 14, 45), [0, 0, 255, 255])
}

test('Chromium previews retain page-local positions and cross-page instance colors', chromium, async () => {
  const preview = await render(root, { file: board, out: join(work, 'sheet-css'), scale: 1 })
  compareSheet(PNG.sync.read(await readFile(preview.png)))
  const frame = await renderFrame(root, { file_path: board, frame_id: 'penx-pages', expected_revision: revisionOf(bytes) })
  assert.deepEqual([PNG.sync.read(frame.png).width, PNG.sync.read(frame.png).height], [24, 10])
})

test('native export of multiple pages retains relative library images, positions and overrides', native, async () => {
  const out = join(work, 'native output', 'sheet.png')
  await nativeExport(root, { file: board, out })
  compareSheet(PNG.sync.read(await readFile(out)))
  assert.deepEqual(await readFile(board), bytes)
  assert.deepEqual(await readdir(join(work, 'native output')), ['sheet.png'])
  const snapshot = join(historyFolder(board), `${revisionOf(bytes)}.pen`)
  await mkdir(historyFolder(board), { recursive: true })
  await writeFile(snapshot, bytes)
  const historic = await nativeExport(root, { file: snapshot, out: join(work, 'native output', 'snapshot.png') })
  compareSheet(PNG.sync.read(await readFile(historic.out)))
  const empty = join(work, 'empty.pen')
  await writeFile(empty, JSON.stringify(paged(page('empty'))))
  const blank = await nativeExport(root, { file: empty })
  const png = PNG.sync.read(await readFile(blank.out))
  assert.deepEqual([png.width, png.height, ...colorAt(png, 0, 0)], [1, 1, 0, 0, 0, 0])
})

test('native CLI keeps a capable renderer on the unmodified board and never publishes a failed retry', async () => {
  const binary = join(work, 'mock.mjs')
  const log = join(work, 'paths.jsonl')
  const options = { file: board, out: join(work, 'fake-export', 'result.png') }
  await writeFile(binary, [
    '#!/usr/bin/env node', 'import {appendFileSync,readFileSync,writeFileSync} from "node:fs"',
    'const arg = name => process.argv[process.argv.indexOf(name) + 1]',
    'const path = arg("--in"), data = JSON.parse(readFileSync(path)), output = arg("--export")',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify([path,data.version]) + "\\n")`,
    'if (process.env.PENX_PAGE_TEST_FAILURE) { writeFileSync(output,"partial"); process.exit(7) }',
    'writeFileSync(output,"capable")',
  ].join('\n'))
  await chmod(binary, 0o700)
  const previous = process.env.PENX_PEN_CLI
  process.env.PENX_PEN_CLI = binary
  try {
    await nativeExport(root, options)
    assert.equal(await readFile(options.out, 'utf8'), 'capable')
    process.env.PENX_PAGE_TEST_FAILURE = '1'
    await assert.rejects(nativeExport(root, options), /fresh PNG/u)
    assert.equal(await readFile(options.out, 'utf8'), 'capable')
    assert.deepEqual(await readdir(join(work, 'fake-export')), ['result.png'])
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(s => JSON.parse(s))
    assert.deepEqual(calls.slice(0, 2), [[board, '2.26'], [board, '2.26']])
    assert.equal(calls[2][1], '2.25')
    const old = join(work, 'old-native-input.pen')
    await writeFile(old, JSON.stringify({ version: '2.25', children: [rectangle('a', 0, 0, 1, 1, '#112233')] }))
    await assert.rejects(nativeExport(root, { ...options, file: old }), /fresh PNG/u)
    const rows = (await readFile(log, 'utf8')).trim().split('\n')
    assert.equal(rows.length, 4)
    assert.deepEqual(JSON.parse(rows[3]), [old, '2.25'])
    await assert.rejects(nativeExport(root, { ...options, signal: AbortSignal.abort(new Error('stop now')) }), /stop now/u)
    assert.equal(await readFile(options.out, 'utf8'), 'capable')
  } finally {
    if (previous === undefined) delete process.env.PENX_PEN_CLI
    else process.env.PENX_PEN_CLI = previous
    delete process.env.PENX_PAGE_TEST_FAILURE
  }
})
