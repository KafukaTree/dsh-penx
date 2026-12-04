import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PNG } from 'pngjs'

// node src/cli/commands.test.mjs <runtime> [cli.js or penx-launcher.mjs] [extracted 0.2.0 runtime]
const [runtimeArg, entryArg = 'lib/cli.js', referenceArg] = process.argv.slice(2)
assert.ok(runtimeArg, 'Pass the absolute or relative runtime directory.')
const runtime = resolve(runtimeArg)
const entry = resolve(entryArg)
const reference = referenceArg && resolve(referenceArg)
const work = realpathSync(mkdtempSync(join(tmpdir(), 'penx-cli-test-')))
const env = {
  ...process.env,
  NODE_OPTIONS: '--disable-warning=ExperimentalWarning --disable-warning=UNDICI-EHPA',
  PENX_LIVE_RUNTIME_DIR: join(work, 'unused-live'),
  PENX_WORKSPACE_STATE_DIR: join(work, 'unused-workspace'),
  PYTHONDONTWRITEBYTECODE: '1',
}
delete env.CODEX_THREAD_ID

const initial = {
  version: '2.25', themes: { Mode: ['Light', 'Dark'] }, variables: {}, children: [
    { type: 'frame', id: 'root', name: '状态卡', x: 0, y: 0, width: 160, height: 100, layout: 'none', fill: '#e8edf3', children: [
      { type: 'frame', id: 'nested', name: 'layer/蓝', x: 10, y: 10, width: 40, height: 30, layout: 'none', fill: '#2050aa' },
      { type: 'rectangle', id: 'box', width: 20, height: 10, x: 50, y: 10, fill: '#006699' },
    ] },
  ],
}
const raw = Buffer.from('\ufeff' + JSON.stringify(initial, null, 2).replace('"width": 40,', '"width": 40.0,'))
const revision = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const originalRevision = createHash('sha256').update(raw).digest('hex')
const tool = [process.execPath, entry, ...(entry.endsWith('penx-launcher.mjs') ? [] : [runtime])]
const releasedTool = reference && [join(reference, 'penx')]
const nodeOnly = process.env.PENX_CLI_TEST_NODE_ONLY === '1' ? join(work, 'bin') : undefined
if (nodeOnly) {
  mkdirSync(nodeOnly)
  symlinkSync(process.execPath, join(nodeOnly, 'node'))
}

function run(executable, args, options = {}) {
  const [program, ...prefix] = executable
  const result = spawnSync(program, [...prefix, ...args], { cwd: work,
    env: { ...env, ...(nodeOnly && executable === tool && { PATH: nodeOnly }), ...options.env },
    input: options.stdin, encoding: 'utf8', timeout: 45_000 })
  assert.ifError(result.error)
  assert.equal(result.status, options.status ?? 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result
}

function parse(result) {
  return JSON.parse(result.stdout || result.stderr)
}

function compare(args, options, text = false, check = () => {}) {
  const result = run(tool, args, options)
  const output = text ? result.stdout : parse(result)
  check(output)
  if (releasedTool) {
    const previous = run(releasedTool, args, options)
    const baseline = text ? previous.stdout : parse(previous)
    assert.deepEqual(output, baseline, args.join(' '))
    check(baseline)
  }
  return output
}

try {
  const board = 'space # 状态.pen'
  const path = join(work, board)
  writeFileSync(path, raw)
  const help = run(tool, ['--help']).stdout
  const requiredOptions = {
    new: ['name', 'width', 'height', 'page-name'], info: [], tree: ['id', 'depth', 'limit'], show: ['id', 'depth'],
    find: ['name', 'text', 'type', 'within', 'exact', 'limit'], add: ['parent', 'json', 'expect-revision'],
    set: ['id', 'json', 'unset', 'expect-revision'], del: ['id', 'expect-revision'],
    move: ['id', 'parent', 'index', 'expect-revision'], ops: ['dry-run', 'within', 'actor', 'expect-revision'],
    var: ['set', 'expect-revision'], render: ['id', 'out', 'theme', 'scale', 'width', 'height', 'bg', 'pdf', 'html-only', 'no-icons'],
    lint: ['strict', 'limit'], import: ['out', 'viewport', 'wait', 'x', 'y', 'profile', 'headed'],
    'prepare-page-capture': [], 'import-page-state': ['capture', 'url', 'source', 'state', 'viewport', 'wait', 'expected-text', 'out', 'selector'],
    'list-page-states': [], skill: [], actor: [], history: ['track', 'import-snapshot'],
    'export-assets': ['id', 'out', 'format', 'expect-revision'], 'review-frames': ['id', 'out', 'inspect-id', 'expect-revision'],
    native: ['out', 'format', 'scale', 'ui', 'wait'], screenshot: ['id', 'out', 'expect-revision', 'no-overwrite'],
  }
  for (const [command, options] of Object.entries(requiredOptions)) {
    assert.match(help, new RegExp(`^  ${command}\\s+\\S`, 'm'), `missing help entry for ${command}`)
    const usage = run(tool, [command, '--help']).stdout
    assert.ok(usage.startsWith(`usage: penx ${command} `))
    for (const option of options) assert.match(usage, new RegExp(`^  --${option}(?:\\s|$)`, 'm'), `${command} --${option}`)
  }
  run(tool, [], { status: 2 })
  run(tool, ['constructor'], { status: 2 })
  run(tool, ['show', board, '--depth', '-1'], { status: 2 })
  run(tool, ['ops', board, '-', '--actor', 'invalid-json'], { status: 2 })

  const info = compare(['info', board])
  assert.equal(info.revision, originalRevision)
  assert.equal(info.nodes, 3)
  assert.equal(info.file, path)
  assert.match(compare(['tree', board], {}, true), /nested frame layer\/蓝 \[40\.0x30\]/u)
  assert.match(compare(['tree', board, '--limit=0'], {}, true), /limited to 0 rows/u)
  assert.match(compare(['tree', board, '--id', 'box'], {}, true), /box rectangle  \[20x10\]/u)
  assert.equal(compare(['show', '--depth', '0', board, '--id', 'root']).children, undefined)
  assert.deepEqual(compare(['show', board]), initial)
  assert.deepEqual(compare(['find', board, '--name', 'l[!x]yer*?', '--type', 'frame']).map(item => item.id), ['nested'])
  assert.deepEqual(compare(['find', board, '--name', '*', '--exact']), [])
  assert.deepEqual(compare(['find', board, '--type', 'frame', '--limit', '1']).map(item => item.id), ['root'])
  assert.deepEqual(compare(['var', board]), {})
  assert.deepEqual(compare(['lint', board, '--strict']), { ok: true, problems: [], problemCount: 0, warnings: [], warningCount: 0, nodes: 3 })
  const warning = structuredClone(initial)
  warning.children[0].children.push({ type: 'text', id: 'invisible', content: 'Hidden' })
  writeFileSync(join(work, 'warning.pen'), JSON.stringify(warning))
  const hits = parse(run(tool, ['find', 'warning.pen', '--text', 'idd', '--within', 'root']))
  assert.deepEqual(hits, [{ id: 'invisible', type: 'text', name: null, textPreview: 'Hidden' }])
  const strict = compare(['lint', 'warning.pen', '--strict', '--limit', '0'], { status: 1 })
  assert.equal(strict.warningCount, 1)
  assert.deepEqual(strict.warnings, [])

  const dryRun = compare(['ops', board, '-', '--dry-run', '--within', 'root', '--expect-revision', originalRevision], {
    stdin: '[{"op":"update","id":"nested","set":{"name":"changed"}}]',
  })
  assert.equal(dryRun.baseRevision, originalRevision)
  assert.equal(dryRun.revision, originalRevision)
  assert.equal(dryRun.applied, 0)
  assert.deepEqual(readFileSync(path), raw)
  const conflict = compare(['set', board, '--id', 'nested', '--expect-revision', '0'.repeat(64)], { status: 1 })
  assert.equal(conflict.code, 'revision_conflict')
  const badBatch = compare(['ops', board, '-'], { status: 1, stdin: '[{"op":"update","id":"missing"}]' })
  assert.equal(badBatch.operation, 1)
  assert.equal(badBatch.op, 'update')
  assert.deepEqual(readFileSync(path), raw)
  const invalid = compare(['set', board, '--id', 'nested', '--json', '{"type":"unknown"}'], { status: 1 })
  assert.equal(invalid.problemCount, 1)
  assert.deepEqual(readFileSync(path), raw)

  const tracked = compare(['history', board, '--track'])
  assert.equal(tracked.tracked, true)
  assert.equal(tracked.current.revision, originalRevision)
  writeFileSync(join(work, 'provided.pen'), JSON.stringify({ version: '2.25', children: [] }))
  const imported = compare(['history', board, '--import-snapshot', 'provided.pen'])
  assert.equal(imported.versions[0].revision, revision(join(work, 'provided.pen')))
  assert.deepEqual(readFileSync(imported.versions[0].file), readFileSync(join(work, 'provided.pen')))
  assert.equal(parse(run(tool, ['skill'])).workflow, 'penx skill local')
  assert.ok(run(tool, ['skill', 'local']).stdout.trim())
  const { libraries, files, fileRoots } = parse(run(tool, ['skill', 'templates']))
  for (const name of ['Pencil 主题', 'PenX 蓝图']) assert.ok(libraries.some(entry => entry.name === name), name)
  for (const { fileIndex, name } of libraries) {
    const { rootIndex, path: relativePath } = files[fileIndex]
    const library = parse(run(tool, ['info', join(fileRoots[rootIndex], relativePath)]))
    assert.ok(library.nodes > 0, `empty template library: ${name}`)
  }
  compare(['actor'])
  const thread = '17d37c52-3cc3-4b02-941c-624ef9d03f13'
  const agentHome = join(work, 'codex')
  const rollout = join(agentHome, 'sessions', '2026/11/30', `rollout-${thread}.jsonl`)
  mkdirSync(dirname(rollout), { recursive: true })
  writeFileSync(rollout, [
    JSON.stringify({ type: 'session_meta', payload: { agent_nickname: 'Fixture  actor', source: { subagent: { thread_spawn: { agent_role: 'Test' } } } } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'Fixture Model' } }),
  ].join('\n'))
  const actor = compare(['actor'], { env: { CODEX_HOME: agentHome, CODEX_THREAD_ID: thread } })
  assert.equal(actor.name, 'Fixture actor')
  assert.equal(actor.model, 'Fixture Model')
  assert.equal(actor.role, 'Test')

  compare(['render', board, '--id', 'root', '--out', 'board-preview', '--theme', 'Mode=Dark', '--html-only', '--no-icons'], {}, false, rendered => {
    assert.equal(rendered.html, 'board-preview.html')
    assert.match(readFileSync(join(work, rendered.html), 'utf8'), /#2050aa/u)
  })
  if (process.env.PENX_CLI_TEST_RENDER === '1') {
    const shotArgs = ['screenshot', board, '--id', 'nested', '--out', 'out/frame.png', '--expect-revision', originalRevision]
    let firstPng
    compare(shotArgs, {}, false, shot => {
      assert.equal(shot.engine, 'css-preview')
      const png = readFileSync(shot.out)
      assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a')
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [40, 30])
      if (firstPng) assert.deepEqual(png, firstPng)
      else firstPng = png
    })
    compare([...shotArgs, '--no-overwrite'], { status: 1 })
    compare([...shotArgs, '--expect-revision', 'f'.repeat(64)], { status: 1 })
    compare(['render', board, '--id', 'root', '--out', 'full', '--scale', '1', '--pdf'], {}, false, preview => {
      assert.deepEqual(preview.pixelSize, [160, 100])
      assert.equal(readFileSync(join(work, preview.pdf), 'ascii').slice(0, 5), '%PDF-')
    })

    const kit = join(work, 'print-kit')
    mkdirSync(kit)
    const fill = { type: 'image', url: './swatch.svg' }
    const block = { type: 'rectangle', id: 'swatch', width: 15, height: 15, fill }
    for (const [directory, color] of [[work, 'red'], [kit, 'blue']]) {
      writeFileSync(join(directory, 'swatch.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="${color}"/></svg>`)
    }
    writeFileSync(join(kit, 'print.lib.pen'), JSON.stringify({ version: '2.25', children: [{ ...block, reusable: true }] }))
    const sheet = join(work, 'print.pen')
    writeFileSync(sheet, JSON.stringify({ version: '2.25', imports: { kit: './print-kit/print.lib.pen' }, children: [
      { type: 'frame', id: 'page', width: 160, height: 90, layout: 'none', fill: '#fff', children: [
        { type: 'group', id: 'group', x: 65, y: 35, children: [{ ...block, x: 5, y: 5 }] },
        { type: 'ref', id: 'imported', ref: 'kit:swatch', x: 110, y: 10 },
      ] },
    ] }))
    const render = (file, ...flags) => parse(run(tool, ['render', file, '--id', 'page', '--out', 'print-result', ...flags]))
    const pixels = result => PNG.sync.read(readFileSync(join(work, result.png)))
    const single = pixels(render(sheet))
    const withPdf = render(sheet, '--pdf')
    assert.deepEqual(withPdf.pixelSize, [320, 180])
    assert.deepEqual(pixels(withPdf).data, single.data)
    const colorAt = (x, y) => [...single.data.subarray(4 * (single.width * y + x), 4 * (single.width * y + x) + 3)]
    assert.deepEqual([colorAt(20, 20), colorAt(150, 90), colorAt(230, 30)], [[255, 255, 255], [255, 0, 0], [0, 0, 255]])
    const pdf = readFileSync(join(work, withPdf.pdf), 'latin1')
    assert.equal([...pdf.matchAll(/\/Type\s*\/Page\b/gu)].length, 1)
    const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/u.exec(pdf)
    assert.ok(box && Math.abs(Number(box[1]) - 120) < 0.8 && Math.abs(Number(box[2]) - 67.5) < 0.8)
    const oldRevision = revision(sheet)
    run(tool, ['history', sheet, '--track'])
    run(tool, ['set', sheet, '--id', 'page', '--json', '{"fill":"#ff9900"}'])
    const snapshot = parse(run(tool, ['history', sheet])).versions.find(version => version.revision === oldRevision)
    assert.ok(snapshot, 'the original page was recorded')
    assert.deepEqual(pixels(render(snapshot.file)).data, single.data)
  }
  const fakePen = join(work, 'fixture-pen')
  writeFileSync(fakePen, ['#!/usr/bin/env node', 'const {writeFileSync} = require("node:fs");',
    'const argv = process.argv.slice(2); const value = flag => argv[argv.indexOf(flag) + 1];',
    'writeFileSync(value("--export"), JSON.stringify({ input: value("--in"), format: value("--export-type"), scale: value("--export-scale") }));',
  ].join('\n'))
  chmodSync(fakePen, 0o700)
  compare(['native', board, '--out', 'native.svg', '--format', 'svg', '--scale', '2'], { env: { PENX_PEN_CLI: fakePen } }, false, native => {
    const nativeCall = JSON.parse(readFileSync(native.out, 'utf8'))
    assert.equal(nativeCall.input, path)
    assert.equal(nativeCall.format, 'svg')
    assert.equal(Number(nativeCall.scale), 2)
  })
  assert.match(parse(run(tool, ['import', 'file:///not-a-webpage'], { status: 1 })).error, /HTTP or HTTPS/u)

  function exerciseEdits(executable, filename, createdPath) {
    const created = parse(run(executable, ['new', createdPath, '--name', '空白', '--width', '160', '--height', '100']))
    assert.match(created.rootId, /^[a-z0-9]{5}$/iu)
    assert.equal(created.revision, revision(join(work, createdPath)))
    assert.equal(parse(run(executable, ['info', createdPath])).roots[0].name, '空白')
    assert.equal(parse(run(executable, ['new', createdPath], { status: 1 })).ok, false)
    writeFileSync(join(work, filename), raw)
    run(executable, ['history', filename, '--track'])
    const added = parse(run(executable, ['add', filename, '--parent', 'root', '--json', '{"id":"added","type":"rectangle","name":"Added","width":8,"height":4}']))
    assert.equal(added.revision, revision(join(work, filename)))
    const changed = parse(run(executable, ['set', filename, '--id', 'added', '--json', '{"fill":"#ffa500","name":"remove"}', '--unset', 'name', '--expect-revision', added.revision]))
    const moved = parse(run(executable, ['move', filename, '--id', 'added', '--parent', 'nested', '--index', '-1', '--expect-revision', changed.revision]))
    const removed = parse(run(executable, ['del', filename, '--id', 'box', '--expect-revision', moved.revision]))
    writeFileSync(join(work, 'value.json'), '32')
    const variable = parse(run(executable, ['var', filename, '--set=--brand=#00aaff', '--set', 'size=@value.json', '--expect-revision', removed.revision]))
    assert.deepEqual(variable.set, ['--brand', 'size'])
    writeFileSync(join(work, 'ops.json'), '\ufeff[{"op":"update","id":"added","set":{"height":6}}]')
    const batch = parse(run(executable, ['ops', filename, 'ops.json', '--within', 'root', '--expect-revision', variable.revision]))
    assert.equal(batch.baseRevision, variable.revision)
    assert.equal(batch.applied, 1)
    assert.equal(batch.revision, revision(join(work, filename)))
    const history = parse(run(executable, ['history', filename]))
    const original = history.versions.find(snapshot => snapshot.revision === originalRevision)
    assert.ok(original, 'The first edit preserved the original board revision')
    assert.deepEqual(readFileSync(original.file), raw)
    return parse(run(executable, ['show', filename]))
  }
  const { fileToken, ...edited } = exerciseEdits(tool, 'node-edit.pen', 'node-new.pen')
  assert.match(fileToken, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu)
  if (releasedTool) assert.deepEqual(edited, exerciseEdits(releasedTool, 'release-edit.pen', 'release-new.pen'))
  assert.equal(edited.children[0].children[0].children[0].fill, '#ffa500')
  assert.equal(edited.children[0].children[0].children[0].height, 6)
  assert.equal(edited.children[0].children[0].children[0].name, undefined)
  console.log(`PenX CLI fixture passed${reference ? ' against the released 0.2.0 CLI' : ''}.`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
