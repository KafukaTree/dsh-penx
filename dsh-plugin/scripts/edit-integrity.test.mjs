import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = await realpath(await mkdtemp(join(tmpdir(), 'penx-edit-test-')))
process.env.PENX_WORKSPACE_STATE_DIR = join(work, 'state')
process.env.PENX_LIVE_RUNTIME_DIR = join(work, 'live')

// Exercise the same published MCP and CLI entry points against either package.
// node scripts/edit-integrity.test.mjs --original /path/to/dsh-penx-0.4.11
// node scripts/edit-integrity.test.mjs --candidate /path/to/built/dsh-plugin
async function probePackage(packageRoot, original) {
  const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  if (original) assert.equal(pkg.version, '0.4.11')
  const runtime = await realpath(join(packageRoot, 'runtime')).catch(() => dirname(root))
  const launch = { command: process.execPath, args: [join(packageRoot, 'lib/mcp.js'), runtime], env: process.env, stderr: 'pipe' }
  async function connect() {
    const client = new Client({ name: 'penx-edit-integrity', version: '1.0.0' })
    await client.connect(new StdioClientTransport(launch))
    return client
  }
  const client = await connect()
  const hash = raw => createHash('sha256').update(raw).digest('hex')
  const rename = name => [{ op: 'update', id: 'page', set: { name } }]
  const call = (name, args) => client.callTool({ name, arguments: args })
  const batch = (file, revision, operations, options = {}) => call('apply_batch', {
    file_path: file, document_wide: true, expected_revision: revision, operations, ...options,
  })
  const resolveNode = (file, revision) => call('resolve_selection_reference', {
    file_path: file, revision, mode: 'saved', nodes: [{ id: 'page', name: 'Page', type: 'frame' }],
  })
  function value(result) {
    assert.equal(Boolean(result.isError), false, JSON.stringify(result.content))
    return result.structuredContent
  }
  try {
    const { tools } = await client.listTools()
    const file = join(work, 'edit.pen')
    const board = { version: '2.25', fileToken: 'cafecafe-0000-4000-8000-000000000001', children: [
      { id: 'page', type: 'frame', name: 'Page', children: [{ id: 'box', type: 'rectangle', metadata: { externalId: 'LONG_ID' } }] },
    ] }
    const raw = JSON.stringify(board, null, 2).replace('"LONG_ID"', '9007199254740993') + '\n'
    await writeFile(file, raw)
    const folder = join(work, '.penx-history', basename(file))
    await mkdir(folder, { recursive: true })
    const revision = hash(raw)
    assert.equal(value(await resolveNode(file, revision)).status, 'same')
    const noop = value(await batch(file, revision, rename('Page')))
    const snapshots = (await readdir(folder)).length
    assert.equal(noop.diskState, original ? 'saved' : 'unchanged')
    assert.equal(snapshots, original ? 1 : 0)
    assert.equal((await readFile(file, 'utf8')) === raw, !original)
    const changed = value(await batch(file, noop.revision, rename('Renamed')))
    const exactId = /"externalId"\s*:\s*(\d+)/u.exec(await readFile(file, 'utf8'))[1]
    assert.equal(exactId, original ? '9007199254740992' : '9007199254740993')
    const renamed = value(await resolveNode(file, revision))
    assert.equal(renamed.status, 'revalidated')
    assert.equal(renamed.nodes[0].name, 'Renamed')
    assert.equal(renamed.revision, changed.revision)
    await writeFile(file, raw.replace('000000000001', '000000000002'))
    const replaced = value(await resolveNode(file, revision))
    assert.equal(replaced.status, original ? 'revalidated' : 'unavailable')
    assert.equal(replaced.readOnly, !original)
    assert.equal(typeof replaced.revision, original ? 'string' : 'undefined')
    console.log(`${pkg.version} selection: same-board rename=${renamed.status}; different board=${replaced.status}, readOnly=${replaced.readOnly}`)
    console.log(`${pkg.version} no-op=${noop.diskState}, new snapshots=${snapshots}; untouched externalId=${exactId}`)

    const { revision: fresh } = value(await call('inspect_design', { file_path: file }))
    const before = await readFile(file, 'utf8')
    const correct = value(await batch(file, fresh, rename('Preview'), { dry_run: true }))
    assert.equal(correct.applied, 0)
    assert.equal(await readFile(file, 'utf8'), before)
    const typo = await batch(file, fresh, rename('Typo'), { dryRun: true })
    assert.equal(Boolean(typo.isError), !original)
    if (!original) assert.match(typo.structuredContent.error, /dryRun/u)
    const afterTypo = await readFile(file, 'utf8')
    assert.equal(afterTypo === before, !original)
    const submitted = value(await batch(file, hash(afterTypo), rename('Explicit save'), { dry_run: false }))
    assert.equal(submitted.diskState, 'saved')
    assert.equal(JSON.parse(await readFile(file, 'utf8')).children[0].name, 'Explicit save')
    const writeTools = tools.filter(tool => tool.annotations?.readOnlyHint !== true)
    if (!original) assert.ok(writeTools.every(tool => tool.inputSchema.additionalProperties === false))
    console.log(`${pkg.version} dry_run=${correct.diskState}/${correct.applied}; dryRun=${typo.isError ? 'rejected' : typo.structuredContent.diskState}; explicit=${submitted.diskState}/${submitted.applied}`)

    const componentFile = join(work, 'component.pen')
    const componentRoot = { id: 'master', type: 'frame', reusable: true, children: [
      { id: 'label', type: 'text', content: 'Default label', fill: '#000000' }, { id: 'slot', type: 'frame' },
    ] }
    const instance = { id: 'use', type: 'ref', ref: 'master', descendants: { label: { content: 'Custom label' } } }
    const components = JSON.stringify({ version: '2.25', children: [componentRoot, instance] })
    await writeFile(componentFile, components)
    const label = async () => {
      const output = join(work, 'preview')
      await promisify(execFile)(process.execPath, [join(packageRoot, 'lib/cli.js'), runtime, 'render', componentFile,
        '--id', 'use', '--html-only', '--no-icons', '--out', output])
      return />(Custom label|Default label)</u.exec(await readFile(output + '.html', 'utf8'))[1]
    }
    assert.equal(await label(), 'Custom label')
    const move = { op: 'move', id: 'label', parent: 'slot' }
    const moved = await batch(componentFile, hash(components), [move])
    assert.equal(Boolean(moved.isError), !original)
    const afterMove = await label()
    assert.equal(afterMove, original ? 'Default label' : 'Custom label')
    if (!original) {
      assert.equal(await readFile(componentFile, 'utf8'), components)
      value(await batch(componentFile, hash(components), [move,
        { op: 'update', id: 'use', set: { descendants: { 'slot/label': { content: 'Custom label' } } } },
      ]))
      assert.equal(await label(), 'Custom label')
    }
    console.log(`${pkg.version} component move=${moved.isError ? 'rejected' : moved.structuredContent.diskState}; CLI HTML text=${afterMove}`)

    const competing = join(work, 'competing.pen')
    const concurrentRaw = JSON.stringify({ version: '2.25', children: [{ id: 'page', type: 'frame', name: 'Before' }] })
    await writeFile(competing, concurrentRaw)
    const concurrentFolder = join(work, '.penx-history', basename(competing))
    await mkdir(concurrentFolder, { recursive: true })
    const starting = hash(concurrentRaw)
    const partial = await batch(competing, starting, [...rename('Partial change'), { op: 'delete', id: 'missing' }])
    assert.equal(partial.isError, true)
    assert.equal(await readFile(competing, 'utf8'), concurrentRaw)
    assert.deepEqual(await readdir(concurrentFolder), [])
    const second = await connect()
    try {
      const attempts = await Promise.all([batch(competing, starting, rename('First writer')),
        second.callTool({ name: 'apply_batch', arguments: { file_path: competing, document_wide: true,
          expected_revision: starting, operations: rename('Second writer') } })])
      assert.equal(attempts.filter(result => !result.isError).length, 1)
      assert.match(attempts.find(result => result.isError).structuredContent.error, /revision_conflict/u)
    } finally {
      await second.close()
    }
    const archived = join(concurrentFolder, starting + '.pen')
    assert.deepEqual(await readdir(concurrentFolder), [starting + '.pen'])
    assert.equal(await readFile(archived, 'utf8'), concurrentRaw)
    const blocked = await batch(archived, starting, rename('Alter history'))
    assert.equal(blocked.isError, true)
    assert.match(blocked.structuredContent.error, /read-only/u)
    assert.equal(await readFile(archived, 'utf8'), concurrentRaw)
    console.log(`${pkg.version} failed batch=0 writes; two MCP processes=1 save/1 revision_conflict; snapshot=read-only`)
  } finally {
    await client.close()
  }
}

async function checkSource() {
  const entry = join(work, 'edit.mjs')
  await build({
    stdin: { resolveDir: root, contents: [
      'export {applyBatch, createDesign} from "./src/operations"',
      'export {commitDesign, trackHistory} from "./src/design-storage"',
      'export {historyFolder, parseExactDocument, revisionOf} from "./src/mcp-document"',
      'export {duplicateBoard} from "./src/host/workspace"',
      'export {resolveSelectionReference} from "./src/selection/server"',
      'export {renderHtml} from "./src/render/html"',
    ].join('\n') },
    outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  })
  const { applyBatch, createDesign, commitDesign, trackHistory, historyFolder, parseExactDocument, revisionOf,
    duplicateBoard, resolveSelectionReference, renderHtml } = await import(pathToFileURL(entry).href)
  const drafts = join(process.env.PENX_WORKSPACE_STATE_DIR, 'Drafts')
  await mkdir(drafts, { recursive: true })
  const file = join(drafts, 'report.pen')
  const { rootId } = await createDesign({ file_path: file, name: 'Page' })
  const initial = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(initial.fileToken)
  initial.children[0].children = [{ id: 'box', type: 'rectangle', metadata: { externalId: 'LONG_ID' } }]
  const raw = JSON.stringify(initial, null, 2).replace('"LONG_ID"', '9007199254740993') + '\n'
  await writeFile(file, raw)
  await trackHistory(file)
  const revision = revisionOf(Buffer.from(raw))
  const batch = (path, rev, ops) => applyBatch({ file_path: path, document_wide: true, expected_revision: rev, operations: ops })
  const rename = name => [{ op: 'update', id: rootId, set: { name } }]
  const ref = { file_path: file, revision, mode: 'saved', nodes: [{ id: rootId, type: 'frame', name: 'Page' }] }
  assert.equal((await resolveSelectionReference(ref)).status, 'same')
  const modified = (await stat(file, { bigint: true })).mtimeNs
  assert.equal((await batch(file, revision, rename('Page'))).diskState, 'unchanged')
  assert.equal((await stat(file, { bigint: true })).mtimeNs, modified)
  assert.deepEqual(await readdir(historyFolder(file)), [])
  assert.equal(await readFile(file, 'utf8'), raw)
  const changed = await batch(file, revision, rename('Renamed'))
  assert.equal(changed.diskState, 'saved')
  assert.match(await readFile(file, 'utf8'), /"externalId":9007199254740993[,}]/)
  assert.equal(await readFile(join(historyFolder(file), revision + '.pen'), 'utf8'), raw)
  await assert.rejects(batch(file, revision, rename('Renamed')), /revision_conflict/)
  const resolved = await resolveSelectionReference(ref)
  assert.equal(resolved.status, 'revalidated')
  assert.equal(resolved.nodes[0].name, 'Renamed')
  assert.equal(resolved.revision, changed.revision)
  assert.equal(resolved.readOnly, false)
  const afterRaw = await readFile(file, 'utf8')
  await assert.rejects(commitDesign(file, JSON.parse(afterRaw), { expectedRevision: changed.revision }), /exact JSON precision/)
  assert.equal(await readFile(file, 'utf8'), afterRaw)
  const { file: copy } = await duplicateBoard(file)
  const copyRaw = await readFile(copy, 'utf8')
  assert.match(copyRaw, /"externalId":9007199254740993[,}]/)
  assert.notEqual(JSON.parse(copyRaw).fileToken, initial.fileToken)
  await writeFile(file, copyRaw.replace('Renamed', 'Page'))
  const swapped = await resolveSelectionReference(ref)
  assert.equal(swapped.status, 'unavailable')
  assert.equal(swapped.readOnly, true)
  assert.equal(swapped.revision, undefined)
  assert.equal((await resolveSelectionReference({ ...ref, mode: 'history' })).readOnly, true)
  const legacy = { version: '2.24', children: [{ id: rootId, type: 'frame', name: 'Page' }] }
  const legacyRaw = JSON.stringify(legacy)
  await writeFile(file, legacyRaw)
  const old = { ...ref, revision: revisionOf(Buffer.from(legacyRaw)) }
  assert.equal((await resolveSelectionReference(old)).status, 'same')
  assert.equal((await batch(file, old.revision, rename('Page'))).diskState, 'unchanged')
  const migrated = await batch(file, old.revision, rename('Updated legacy board'))
  assert.equal((await resolveSelectionReference(old)).readOnly, true)
  const newRef = { ...old, revision: migrated.revision, nodes: [{ ...old.nodes[0], name: 'Updated legacy board' }] }
  await batch(file, migrated.revision, rename('Second edit'))
  assert.equal((await resolveSelectionReference(newRef)).status, 'revalidated')
  console.log('PASS selection continuity, duplicate identity, and legacy references')
  console.log('PASS exact integer, no-op bytes, mtime, history, and stale revision')

  const numbers = Buffer.from('[9007199254740992,-9007199254740993,1.234567890123456789,1e999,1e-999,-0]')
  const numeric = parseExactDocument(Buffer.from(`{"values":${numbers}}`))
  assert.equal(numeric.hasPreciseNumbers, true)
  assert.equal(JSON.stringify(numeric.data.values), numbers.toString())
  assert.equal(parseExactDocument(Buffer.from('{"values":[1.0,1e2,0.25,4.0000000000000000]}')).hasPreciseNumbers, false)

  const duplicate = join(drafts, 'duplicate.pen')
  const repeated = '{"version":"2.25","children":[{"id":"f","type":"frame","metadata":{"key":1,"\\u006bey":2}}]}'
  await writeFile(duplicate, repeated)
  await trackHistory(duplicate)
  const duplicateRevision = revisionOf(Buffer.from(repeated))
  assert.equal(parseExactDocument(Buffer.from(repeated)).hasDuplicateKeys, true)
  assert.equal(parseExactDocument(Buffer.from(repeated.replace('"key":1', '"key":9007199254740993'))).hasDuplicateKeys, true)
  const unambiguous = { items: [{ key: 1 }, { key: 2 }], text: 'Ignore \"key\": {\"key\": 1}', 'spaced ': 0, spaced: 1 }
  assert.equal(parseExactDocument(Buffer.from(JSON.stringify(unambiguous))).hasDuplicateKeys, false)
  const escapedText = JSON.stringify({ note: '"'.repeat(3_000_000), children: [] })
  assert.equal(parseExactDocument(Buffer.from(escapedText)).hasDuplicateKeys, false)
  await assert.rejects(batch(duplicate, duplicateRevision, [{ op: 'update', id: 'f', set: { name: 'Edited' } }]), /duplicate JSON/)
  await assert.rejects(commitDesign(duplicate, JSON.parse(repeated), { expectedRevision: duplicateRevision, preservesExactNumbers: true }), /duplicate JSON/)
  await assert.rejects(duplicateBoard(duplicate, 'bad copy'), /duplicate JSON/)
  assert.equal((await readdir(drafts)).includes('bad copy.pen'), false)
  assert.equal(await readFile(duplicate, 'utf8'), repeated)
  assert.deepEqual(await readdir(historyFolder(duplicate)), [])
  console.log('PASS duplicate member names preserve original bytes and block lossy writes')

  const components = join(work, 'components.pen')
  const text = { id: 'label', type: 'text', content: 'Default label', fill: '#000000' }
  const component = { id: 'master', type: 'frame', reusable: true, children: [text, { id: 'slot', type: 'frame' }] }
  const instance = { id: 'use', type: 'ref', ref: 'master', descendants: { label: { content: 'Custom label' } } }
  const wrapper = { id: 'wrapper', type: 'frame', children: [{ id: 'inside', type: 'ref', ref: 'master' }] }
  const nested = { id: 'nested', type: 'ref', ref: 'wrapper', descendants: { 'inside/label': { content: 'Nested label' } } }
  const componentRaw = JSON.stringify({ version: '2.25', children: [component, instance, wrapper, nested] })
  await writeFile(components, componentRaw)
  await trackHistory(components)
  const componentRev = revisionOf(Buffer.from(componentRaw))
  const visibleLabel = async () => renderHtml(work, JSON.parse(await readFile(components, 'utf8')), components,
    { id: 'use', noIcons: true }).html
  assert.match(await visibleLabel(), />Custom label</)
  const move = { op: 'move', id: 'label', parent: 'slot' }
  await assert.rejects(batch(components, componentRev, [move]), error => {
    const { problems } = JSON.parse(error.message)
    return problems.some(problem => problem.id === 'use' && problem.path === 'label')
      && problems.some(problem => problem.id === 'nested' && problem.path === 'inside/label')
  })
  assert.equal(await readFile(components, 'utf8'), componentRaw)
  assert.deepEqual(await readdir(historyFolder(components)), [])
  assert.match(await visibleLabel(), />Custom label</)
  const repairNested = { op: 'update', id: 'nested', set: { descendants: { 'inside/slot/label': { content: 'Nested label' } } } }
  await assert.rejects(batch(components, componentRev, [move,
    { op: 'update', id: 'use', set: { descendants: { 'wrong/label': { content: 'Custom label' } } } }, repairNested,
  ]), error => JSON.parse(error.message).problems.some(problem => problem.id === 'use' && problem.path === 'wrong/label'))
  assert.equal(await readFile(components, 'utf8'), componentRaw)
  assert.deepEqual(await readdir(historyFolder(components)), [])
  await batch(components, componentRev, [move,
    { op: 'update', id: 'use', set: { descendants: { 'slot/label': { content: 'Custom label' } } } }, repairNested,
  ])
  assert.match(await visibleLabel(), />Custom label</)
  console.log('PASS component move guard, atomic repair, and rendered instance text')
}

try {
  const [mode, packageRoot] = process.argv.slice(2)
  if (!mode) await checkSource()
  else if (['--original', '--candidate'].includes(mode) && packageRoot) await probePackage(resolve(packageRoot), mode === '--original')
  else throw new Error('Usage: edit-integrity.test.mjs [--original|--candidate PACKAGE_DIRECTORY]')
} finally {
  await rm(work, { recursive: true, force: true })
}
