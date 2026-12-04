/**
 * Unit tests for the pure layers — the document algebra, the document guards, the
 * host shared barrel, and the MCP tool contract. esbuild bundles each layer to a
 * temporary module first, so the TypeScript sources run without a loader.
 *
 *   node scripts/unit-test.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
// Windows runners can expose TEMP by its DOS short name. Start from the
// canonical directory so test expectations match the path returned by PenX.
const out = mkdtempSync(join(realpathSync.native(tmpdir()), 'penx-unit-'))

async function load(entry, file) {
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: join(out, file),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'warning',
  })
  return import(pathToFileURL(join(out, file)).href)
}

const passes = []
const check = async (name, run) => { await run(); passes.push(name) }

try {
  const design = await load('src/design/index.ts', 'design.mjs')
  const document = await load('src/mcp-document.ts', 'document.mjs')
  const shared = await load('src/host/shared.ts', 'shared.mjs')
  const locale = await load('src/client/locale.ts', 'locale.mjs')
  const geo = await load('src/render/html/geometry.ts', 'geometry.mjs')

  await check('newDocument has the current version and no children', () => {
    const doc = design.newDocument()
    assert.equal(doc.version, design.DOC_VERSION)
    assert.deepEqual(doc.children, [])
  })

  await check('applyOps adds, updates, moves, and deletes nodes', () => {
    const doc = design.newDocument()
    const [frame] = design.applyOps(doc, [{ op: 'add', parent: null, node: { type: 'frame', name: 'Root' } }])
    assert.equal(doc.children.length, 1)
    assert.equal(doc.children[0].id, frame.id)

    const [box] = design.applyOps(doc, [{ op: 'add', parent: frame.id, node: { type: 'rect', name: 'Box' } }])
    assert.equal(doc.children[0].children.length, 1)

    design.applyOps(doc, [{ op: 'update', id: box.id, set: { name: 'Renamed' } }])
    assert.equal(doc.children[0].children[0].name, 'Renamed')

    design.applyOps(doc, [{ op: 'move', id: box.id, parent: null }])
    assert.equal(doc.children.length, 2)
    assert.equal(doc.children[0].children.length, 0)

    design.applyOps(doc, [{ op: 'delete', id: box.id }])
    assert.equal(doc.children.length, 1)
  })

  await check('applyOps reports a bad operation as BatchError without corrupting the document', () => {
    const doc = design.newDocument()
    assert.throws(() => design.applyOps(doc, [{ op: 'nope' }]), design.BatchError)
    assert.deepEqual(doc.children, [])
  })

  await check('parseDocument round-trips a freshly created document', () => {
    const doc = design.newDocument()
    const parsed = document.parseDocument(Buffer.from(JSON.stringify(doc)))
    assert.equal(parsed.data.version, design.DOC_VERSION)
    assert.deepEqual(parsed.data.children, [])
  })

  await check('requireNodePath rejects an unknown id', () => {
    const parsed = document.parseDocument(Buffer.from(JSON.stringify(design.newDocument())))
    assert.throws(() => document.requireNodePath(parsed.data, 'missing'))
  })

  await check('find_nodes searches literal text, rich text runs and themed strings with the same filters', async () => {
    const { readTools } = await load('src/mcp-read.ts', 'read.mjs')
    const file = join(out, 'text search.pen')
    const phrase = '欢迎测试和反馈'
    const content = '开头很长。'.repeat(60) + phrase + '。'
    writeFileSync(file, JSON.stringify({ version: '2.26', themes: { Language: ['EN', 'ZH'] }, variables: {
      label: { type: 'string', value: [{ value: 'Welcome', theme: { Language: 'EN' } }, { value: phrase, theme: { Language: 'ZH' } }] },
    }, children: [{ id: 'page', type: 'page', children: [{ id: 'frame', type: 'frame', theme: { Language: 'ZH' }, children: [
      { id: 'intro', name: '公告开头…', type: 'text', content },
      { id: 'styled', name: '公告译文', type: 'text', content: ['欢迎', { content: '测试和', fontWeight: 'bold' }, { content: '反馈' }] },
      { id: 'note', type: 'note', content: '$label' },
      { id: 'caption', type: 'text', name: phrase, content: 'Questions? *' },
    ] }] }] }))
    const search = filters => readTools.find_nodes({ file_path: file, ...filters }, async () => null)
    const found = await search({ text: phrase, within: 'frame' })
    assert.deepEqual(found.nodes.map(node => node.id), ['intro', 'styled', 'note'])
    assert.deepEqual(found.nodes[0].path, ['page', 'frame', 'intro'])
    const detailed = await search({ text: phrase, within: 'frame', detail: 'full', limit: 1 })
    assert.deepEqual(detailed.nodes[0].path.map(layer => layer.id), found.nodes[0].path)
    assert.ok(found.nodes[0].textPreview.includes(phrase) && found.nodes[0].textPreview.length < 170)
    assert.deepEqual((await search({ text: phrase, exact: true, type: 'text' })).nodes.map(node => node.id), ['styled'])
    assert.equal((await search({ text: phrase, name: '公告译*', within: 'styled' })).count, 1)
    assert.equal((await search({ text: 'Welcome' })).count, 0)
    assert.deepEqual((await search({ text: '? *' })).nodes.map(node => node.id), ['caption'])
    assert.equal((await search({ text: phrase, limit: 2 })).truncated, true)
    assert.ok(!(await search({ name: phrase })).nodes.some(node => 'textPreview' in node))
  })

  await check('inspectDocument flags a dangling ref and newIssues diffs it out', () => {
    const bad = { version: design.DOC_VERSION, children: [{ id: 'a1', type: 'ref', ref: 'nope' }] }
    const inspection = design.inspectDocument(bad)
    assert.ok(inspection.errors.length > 0, 'expected at least one validation error')
    assert.equal(design.newIssues([], inspection.errors).length, inspection.errors.length)
  })

  await check('host/shared barrel still exposes every helper', () => {
    for (const name of [
      'BridgeError', 'errorMessage', 'errorCode', 'revisionOf', 'identifier', 'capability', 'equalToken', 'blankDraft',
      'canonicalPath', 'exists', 'penPath', 'workspaceState', 'validViewField', 'MAX_OPEN_FILES', 'REVISION',
      'stringArgument', 'listArgument', 'booleanArgument', 'objectArgument', 'serialQueue',
      'DOC_VERSION', 'historyFolder', 'isSnapshot', 'label', 'liveActor',
    ]) {
      assert.ok(name in shared, `host/shared is missing ${name}`)
    }
    assert.equal(shared.equalToken('same', 'same'), true)
    assert.equal(shared.equalToken('a', 'bb'), false)
    assert.equal(shared.blankDraft().data.version, shared.DOC_VERSION)
  })

  await check('serialQueue runs work in submission order', async () => {
    const queue = shared.serialQueue()
    const order = []
    await Promise.all([
      queue(async () => { order.push(1) }),
      queue(async () => { order.push(2) }),
      queue(async () => { order.push(3) }),
    ])
    assert.deepEqual(order, [1, 2, 3])
  })

  await check('MCP contract exposes page capture, component export and multi-frame review', () => {
    const contract = JSON.parse(readFileSync(join(root, 'src/mcp-tools.json'), 'utf8'))
    const names = contract.tools.map((tool) => tool.name)
    for (const name of ['prepare_page_capture', 'list_page_states', 'import_page_state', 'review_frames', 'export_design_assets',
      'find_nodes', 'measure_frame', 'inspect_style']) assert.ok(names.includes(name))
    assert.equal(new Set(names).size, names.length, 'tool names must be unique')
    for (const tool of contract.tools) {
      const firstLine = tool.description.trim().split('\n', 1)[0].replace(/\s+/gu, ' ').trim()
      assert.ok(firstLine.length > 0 && firstLine.length <= 160, `${tool.name} needs a complete first line in the DSH catalog`)
      assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema must be an object`)
      if (tool.annotations?.readOnlyHint !== true) {
        assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must reject unknown arguments before acting`)
      }
      for (const required of tool.inputSchema.required ?? []) {
        assert.ok(Object.hasOwn(tool.inputSchema.properties ?? {}, required), `${tool.name} requires undefined property ${required}`)
      }
    }
  })

  const route = await load('src/host/route.ts', 'route.mjs')

  // A tiny bridge stand-in so the composed /dsh-penx route table can be driven directly.
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/v1/sidebar')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ token: 'sidebar-token', viewId: 'view-1' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ echo: request.url }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const fakeBridge = {
    ensure: async () => ({ ok: true, baseUrl, homeToken: 'home-token', pid: 42 }),
    current: () => undefined,
    forward: async (pathname) => ({ status: 200, payload: { echo: pathname } }),
    dispose: () => {},
  }
  const handler = route.createRouteHandler({ route: '/dsh-penx', bundled: true, bridge: fakeBridge, mcpManager: () => undefined })

  const request = (method, url, headers = {}, body) => {
    const stream = Readable.from(body === undefined ? [] : [Buffer.from(body)])
    Object.assign(stream, { method, url, headers })
    return stream
  }
  const response = () => {
    const captured = { status: 0, headers: null, text: '' }
    const res = {
      headersSent: false, destroyed: false,
      writeHead: (status, headers) => { captured.status = status; captured.headers = headers },
      end: (chunk) => { captured.text = chunk ?? '' },
      destroy: () => {},
    }
    return { res, captured, json: () => JSON.parse(captured.text) }
  }

  await check('route rejects a request without the dsh-penx header (403)', async () => {
    const { res, captured } = response()
    await handler(request('GET', '/dsh-penx/health'), res)
    assert.equal(captured.status, 403)
  })

  await check('route answers unknown and unhandled paths (404)', async () => {
    const { res, captured } = response()
    await handler(request('GET', '/dsh-penx/nope', { 'x-dsh-penx': '1' }), res)
    assert.equal(captured.status, 404)
    assert.equal(captured.status === 404 && JSON.parse(captured.text).error, 'not found')
  })

  await check('route reports health from the bridge process', async () => {
    const { res, captured, json } = response()
    await handler(request('GET', '/dsh-penx/health', { 'x-dsh-penx': '1' }), res)
    assert.equal(captured.status, 200)
    assert.equal(json().ok, true)
    assert.equal(json().pid, 42)
  })

  await check('route maps mcp-status when no manager is present', async () => {
    const { res, captured, json } = response()
    await handler(request('GET', '/dsh-penx/mcp-status', { 'x-dsh-penx': '1' }), res)
    assert.equal(captured.status, 200)
    assert.equal(json().state, 'managed')
  })

  await check('route returns a home URL, and a sidebar token when asked', async () => {
    const plain = response()
    await handler(request('POST', '/dsh-penx/home', { 'x-dsh-penx': '1' }), plain.res)
    assert.equal(plain.captured.status, 200)
    assert.match(plain.json().url, /#home-token$/u)
    const side = response()
    await handler(request('POST', '/dsh-penx/home', { 'x-dsh-penx': '1', 'x-dsh-penx-sidebar': 's1' }), side.res)
    assert.equal(side.captured.status, 200)
    assert.equal(side.json().sidebarToken, 'sidebar-token')
    assert.match(side.json().url, /viewId=view-1/u)
  })

  await check('route validates /open and forwards a valid one', async () => {
    const invalid = response()
    await handler(request('POST', '/dsh-penx/open', { 'x-dsh-penx': '1', 'content-type': 'application/json' }, '{}'), invalid.res)
    assert.equal(invalid.captured.status, 400)
    assert.equal(invalid.json().error, 'file is required')
    const valid = response()
    await handler(request('POST', '/dsh-penx/open', { 'x-dsh-penx': '1', 'content-type': 'application/json' }, JSON.stringify({ file: '/tmp/x.pen' })), valid.res)
    assert.equal(valid.captured.status, 200)
  })

  await check('route short-circuits /close with a sidebar token when no bridge runs', async () => {
    const { res, captured, json } = response()
    await handler(request('POST', '/dsh-penx/close', { 'x-dsh-penx': '1', 'content-type': 'application/json' }, JSON.stringify({ sidebarToken: 'abc' })), res)
    assert.equal(captured.status, 200)
    assert.equal(json().ok, true)
  })

  await check('route forwards /canvases and /status to the bridge', async () => {
    for (const [method, path] of [['GET', '/dsh-penx/canvases'], ['GET', '/dsh-penx/status?canvasId=1']]) {
      const { res, captured } = response()
      await handler(request(method, path, { 'x-dsh-penx': '1' }), res)
      assert.equal(captured.status, 200)
    }
  })

  await check('route turns a thrown bridge error into 500', async () => {
    const failing = route.createRouteHandler({
      route: '/dsh-penx', bundled: true,
      bridge: { ...fakeBridge, forward: async () => { throw new Error('boom') } },
      mcpManager: () => undefined,
    })
    const { res, captured, json } = response()
    await failing(request('GET', '/dsh-penx/canvases', { 'x-dsh-penx': '1' }), res)
    assert.equal(captured.status, 500)
    assert.equal(json().error, 'boom')
  })

  await new Promise((resolve) => server.close(resolve))


  await check('client locale dictionaries share one key set and fall back to Chinese', () => {
    const zhKeys = Object.keys(locale.zh).sort()
    assert.deepEqual(Object.keys(locale.en).sort(), zhKeys)
    for (const key of zhKeys) assert.ok(locale.en[key].trim(), `en.${key} is empty`)
    // Before installLocale runs, t() must serve the original Chinese text.
    assert.equal(locale.t('retry'), locale.zh.retry)
    assert.equal(locale.t('openHomeFailed', { status: 404 }), '打开家园失败（404）')
  })

  await check('client locale survives a hot upgrade from the legacy namespace and cleans up on disable', () => {
    const legacy = { zh: { retry: '旧版' }, en: { retry: 'Old' } }
    const registered = new Map([['dsh-penx', legacy]])
    const registry = {
      register(namespace, dictionaries) {
        assert.ok(!registered.has(namespace), `Occupied locale namespace: ${namespace}`)
        registered.set(namespace, dictionaries)
        return () => registered.delete(namespace)
      },
      bind: namespace => key => registered.get(namespace)?.en[key] ?? key,
    }
    for (let cycle = 0; cycle < 2; cycle++) {
      const dispose = locale.installLocale(registry)
      assert.equal(locale.t('retry'), 'Retry')
      assert.equal(registered.size, 2)
      dispose()
      assert.equal(locale.t('retry'), '重试')
      assert.deepEqual([...registered], [['dsh-penx', legacy]])
    }
  })

  await check('render geometry helpers round, size, escape and bounds', () => {
    assert.equal(geo.round(2.5), 2)
    assert.equal(geo.round(3.5), 4)
    assert.equal(geo.round(2.4), 2)
    assert.equal(geo.number('12.5'), 12.5)
    assert.equal(geo.number('nope', 7), 7)
    assert.equal(geo.decimal(1.2345, 2), 1.23)
    assert.equal(geo.boxLength(8), '8px')
    assert.equal(geo.boxLength([1, 2, 3, 4]), '1px 2px 3px 4px')
    assert.equal(geo.escapeHtml('<a"&>'), '&lt;a&quot;&amp;&gt;')
    assert.deepEqual(geo.pathBounds('M0 0 L10 0 L10 5 Z'), [0, 0, 10, 5])
  })

  // canonicalPath resolves an existing file; exercised here because paths.ts now owns it.
  await check('canonicalPath returns the real path of an existing file', async () => {
    const file = join(out, 'sample.pen')
    writeFileSync(file, '{}')
    assert.equal(shared.canonicalPath(file), realpathSync.native(file))
  })

  const read = await load('src/mcp-read.ts', 'read.mjs')
  const engine = async () => null

  await check('list_variables reports usage, unused and undeclared variables', async () => {
    const file = join(out, 'variables.pen')
    writeFileSync(file, JSON.stringify({
      version: '2.25',
      variables: { primary: { value: '#4176e6' }, spacing: { value: 8 }, chained: { value: '$primary' }, orphan: { value: '#000' } },
      children: [{ type: 'frame', id: 'root', name: 'Root', width: 200, height: 100, layout: 'none', children: [
        { type: 'rectangle', id: 'box', name: 'Box', x: 0, y: 0, width: 40, height: 40, fill: { type: 'solid', color: '$primary' } },
        { type: 'text', id: 'label', name: 'Label', x: 0, y: 50, content: 'Price $100', fill: '$missing' },
        { type: 'frame', id: 'row', name: 'Row', x: 0, y: 60, layout: 'horizontal', gap: '$spacing', children: [] },
      ] }],
    }))
    const result = await read.readTools.list_variables({ file_path: file }, engine)
    assert.deepEqual(Object.keys(result.variables), ['primary', 'spacing', 'chained', 'orphan'])
    assert.equal(result.usage[0].name, 'primary')
    assert.equal(result.usage[0].references, 2)
    assert.deepEqual(result.usage[0].nodes, ['box'])
    assert.deepEqual(result.usage[0].properties, ['fill.color', 'variables.chained.value'])
    assert.deepEqual(result.usage.find(item => item.name === 'spacing').properties, ['gap'])
    assert.deepEqual(result.unused, ['chained', 'orphan'])
    // Prose that merely contains a dollar sign is not a reference.
    assert.deepEqual(result.undeclared, ['missing'])
  })

  await check('inspect_design reports the canvas showing the saved revision', async () => {
    const file = join(out, 'inspect.pen')
    writeFileSync(file, JSON.stringify({ version: '2.25', children: [{ type: 'frame', id: 'root', name: 'Root', width: 80, height: 40 }] }))
    const result = await read.readTools.inspect_design({ file_path: file }, engine)
    assert.equal(result.frame.id, 'root')
    assert.ok('canvasId' in result)
    assert.deepEqual(result.history, { tracked: false, versions: 0, recent: [] })
  })

  await check('the merged tools stay out of the contract', () => {
    const contract = JSON.parse(readFileSync(join(root, 'src/mcp-tools.json'), 'utf8'))
    const names = contract.tools.map((tool) => tool.name)
    assert.equal(names.includes('export_frame'), false)
    assert.equal(names.includes('list_design_history'), false)
    assert.ok(names.includes('screenshot_frame'))
  })

  const ops = await load('src/operations.ts', 'operations.mjs')

  await check('read_penx_skill lists workflow sections and pages one of them', async () => {
    const runtime = join(out, 'runtime')
    mkdirSync(join(runtime, 'official-skills/guide'), { recursive: true })
    writeFileSync(join(runtime, 'SKILL.md'), '# PenX local workflow\n\nIntro.\n\n## Capture a tab\n\nCapture body.\n\n## Edit a board\n\nEdit body.\n')
    const contents = JSON.parse(await ops.readPenxSkill(runtime, 'local'))
    assert.equal(contents.id, 'local')
    assert.deepEqual(contents.sections.map((section) => section.title), ['PenX local workflow', 'Capture a tab', 'Edit a board'])
    assert.deepEqual(contents.sections[1].read, { name: 'local', section: 'workflow', offset: contents.sections[1].offset })
    const page = JSON.parse(await ops.readPenxSkill(runtime, 'local', { section: 'workflow', offset: contents.sections[1].offset }))
    assert.equal(page.section, 'workflow')
    assert.ok(page.guide.startsWith('## Capture a tab'))
    assert.equal((await ops.readPenxSkill(runtime, 'local', { detail: 'full' })).length, contents.total)
    await assert.rejects(ops.readPenxSkill(runtime, 'local', { section: 'guide' }), /section must be "guide" or "workflow"/)
  })

  await check('list_boards pages and filters by query', async () => {
    const runtime = join(out, 'runtime')
    const directory = join(out, 'boards')
    mkdirSync(directory, { recursive: true })
    for (const name of ['alpha.pen', 'beta.pen', 'gamma-deepseek.pen']) writeFileSync(join(directory, name), '{}')
    const first = await ops.runTool(runtime, 'list_boards', { directory })
    assert.equal(first.total, 3)
    assert.equal(first.boards.length, 3)
    assert.equal(first.hasMore, false)
    const second = await ops.runTool(runtime, 'list_boards', { directory, offset: 2, limit: 2 })
    assert.equal(second.boards.length, 1)
    assert.equal(second.nextOffset, null)
    const filtered = await ops.runTool(runtime, 'list_boards', { directory, query: 'DEEPSEEK' })
    assert.deepEqual(filtered.boards.map((board) => board.name), ['gamma-deepseek.pen'])
    await assert.rejects(ops.runTool(runtime, 'list_boards', { directory, query: '  ' }), /query must be a non-empty string/)
  })

  console.log(`unit: PASS (${passes.length} checks)`)
} finally {
  rmSync(out, { recursive: true, force: true })
}
