import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { PNG } from 'pngjs'
import { findBrowser } from './runtime-paths.mjs'

// With no arguments, test the maintenance source. The optional archive runs its published bridge process.
const [mode, archive] = process.argv.slice(2)
if (mode !== undefined && (!['--original', '--package'].includes(mode) || !archive)) {
  throw new Error('Usage: node scripts/live-bridge-test.mjs [--original 0.4.11.tgz | --package candidate.tgz]')
}
const original = mode === '--original'
const root = fileURLToPath(new URL('..', import.meta.url))
const temporary = await realpath(await mkdtemp('/tmp/penx-live-test-'))
process.env.PENX_WORKSPACE_STATE_DIR = join(temporary, 'state')
process.env.PENX_LIVE_RUNTIME_DIR = join(temporary, 'relay')
const drafts = join(temporary, 'state/Drafts')
const runtime = join(temporary, 'runtime')
const limit = 32 * 1024 * 1024
const templateToken = '137af161-0dbc-41fd-a325-d370273e2c8c'
const template = `{"version":"2.25","fileToken":"${templateToken}","externalId":9007199254740993,"children":[{"type":"frame","id":"blueprint-web","name":"Template"}]}`
const revisionOf = bytes => createHash('sha256').update(bytes).digest('hex')
let bridge, observer, clock, startBridge, independent

async function fixture(folder, name, raw) {
  const path = join(folder, name)
  await writeFile(path, raw)
  return path
}

function pages() {
  return { version: '2.25', fileToken: randomUUID(), children: Array.from({ length: 100 }, (_, page) => ({
    type: 'frame', id: `page-${page}`, name: `Page ${page}`, width: 1120, height: 840,
    children: Array.from({ length: 100 }, (_, i) => ({ type: 'rectangle', id: `rect-${page}-${i}`, name: `矩形 ${page}/${i}`,
      x: i % 10 * 100, y: Math.floor(i / 10) * 74, width: 90, height: 64, fill: '#ec6b60' })),
  })) }
}

async function bundle(source, name) {
  const out = join(temporary, `${name}.mjs`)
  await build({ absWorkingDir: root, stdin: { contents: source, resolveDir: root }, bundle: true,
    platform: 'node', format: 'esm', target: 'node22', packages: 'external', outfile: out })
  return import(pathToFileURL(out).href)
}

async function startPackage() {
  await promisify(execFile)('tar', ['-xzf', resolve(archive), '-C', temporary])
  const pkg = join(temporary, 'package')
  const { version } = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  if (original) assert.equal(version, '0.4.11')
  console.log(`Testing archive ${version} with a temporary synthetic library and boards`)
  await symlink(join(pkg, 'runtime/penx_live.html'), join(runtime, 'penx_live.html'))
  const child = spawn(process.execPath, [join(pkg, 'lib/bridge.js'), runtime, '--port', '0'], {
    cwd: temporary, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })
  let timer
  try {
    const line = await Promise.race([
      once(lines, 'line').then(([text]) => text),
      exited.then(([code]) => { throw new Error(`Bridge exited before startup (${code})`) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Bridge did not start')), 10_000) }),
    ])
    const handshake = JSON.parse(line)
    assert.equal(handshake.ok, true)
    return { handshake, async close() { child.kill('SIGTERM'); await exited } }
  } catch (error) {
    child.kill('SIGTERM')
    await exited.catch(() => {})
    throw error
  } finally { lines.close(); clearTimeout(timer) }
}

function protocol({ baseUrl, homeToken }, headers = {}) {
  async function send(url, token, fields, extraHeaders = {}, method = 'POST') {
    const response = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers, ...extraHeaders },
      body: JSON.stringify(fields) })
    return { status: response.status, data: await response.json() }
  }
  async function success(response) {
    const { status, data } = await response
    assert.equal(status, 200, data.error)
    return data
  }
  const sidebar = () => success(send(`${baseUrl}/v1/sidebar`, homeToken, { token: 'new' }))
  const closeSidebar = panel => success(send(`${baseUrl}/v1/sidebar`, homeToken, { token: panel.token }, {}, 'DELETE'))
  const host = async (panel, name, args) => (await success(send(`${baseUrl}/v1/host`, panel.token, { name, arguments: args }))).result
  const open = async (panel, file) => (await host(panel, 'choose_live_canvas_files', { file_paths: [file], open_files: [] })).bindings[0]
  const browser = async file => {
    const session = await success(send(`${baseUrl}/v1/open`, homeToken, { file }))
    const url = new URL(session.url)
    return { url: url.origin + url.pathname, token: url.hash.slice(1), id: session.id }
  }
  const sendCanvas = (binding, client, action, fields = {}, panel) => send(`${binding.url}/bridge`, binding.token,
    { action, client, ...fields }, panel ? { 'x-penx-sidebar': panel.token } : {})
  const receive = async (...args) => (await success(sendCanvas(...args))).value
  const heartbeat = (panel, files) => host(panel, 'poll_live_canvas_workspace', {
    view_id: panel.viewId, token: panel.token, files, active_file: files[0] ?? null,
  })
  return { sidebar, closeSidebar, host, open, browser, sendCanvas, receive, heartbeat }
}

function renamePage(loaded, name) {
  const doc = JSON.parse(loaded.content)
  doc.children[0].name = name
  return { fileURI: loaded.fileURI, content: JSON.stringify(doc) }
}

async function capacityAndWindows(api) {
  const first = await api.sidebar()
  const second = await api.sidebar()
  const raw = JSON.stringify(pages())
  const file = await fixture(drafts, '100-pages.pen', raw)
  const a = await api.open(first, file)
  const same = await api.host(first, 'choose_live_canvas_file', { file_path: file })
  assert.equal(same.url, a.url)
  const selectedAgain = await api.host(first, 'choose_live_canvas_files', { file_paths: [file], open_files: [file] })
  assert.deepEqual(selectedAgain, { files: [file], bindings: [] })
  let alice = await api.receive(a, 'alice', 'load', {}, first)
  const saved = renamePage(alice, 'Edited first page')
  const size = Buffer.byteLength(JSON.stringify({ action: 'save', client: 'alice', ...saved }))
  assert.ok(Buffer.byteLength(raw) > 1_000_000 && size < limit)
  const reply = await api.sendCanvas(a, 'alice', 'save', saved)
  if (original) {
    assert.equal(reply.status, 400)
    assert.equal(await readFile(file, 'utf8'), raw)
  } else {
    assert.equal(reply.status, 200)
    assert.equal(reply.data.value, 0)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).children[0].name, 'Edited first page')
    alice = await api.receive(a, 'alice', 'load', {}, first)
    assert.equal(JSON.parse(alice.content).children[0].name, 'Edited first page')
  }
  console.log(`100 × 100 rectangles: file ${Buffer.byteLength(raw)} bytes, save request ${size} bytes, HTTP ${reply.status}, disk ${original ? 'original' : 'edited and reopened'}`)

  await api.receive(a, 'alice', 'ready', { viewId: first.viewId })
  await api.receive(a, 'alice', 'selection', { nodes: [{ id: 'page-0' }] })
  const b = await api.open(second, file)
  const bob = await api.receive(b, 'bob', 'load', {}, second)
  await api.receive(b, 'bob', 'ready', { viewId: second.viewId })
  await api.receive(b, 'bob', 'selection', { nodes: [{ id: 'page-1' }] })
  if (original) {
    assert.equal(a.url, b.url)
    assert.equal((await api.sendCanvas(a, 'alice', 'history')).status, 409)
    await api.receive(a, 'alice-back', 'load', {}, first)
    assert.equal((await api.sendCanvas(b, 'bob', 'history')).status, 409)
    console.log('Two panels: one binding, both clients displaced with HTTP 409 in alternation')
  } else {
    assert.notEqual(a.url, b.url)
    assert.notEqual(alice.canvasId, bob.canvasId)
    assert.equal(alice.revision, bob.revision)
    assert.deepEqual((await observer.select(file, alice.canvasId)).state.selection, [{ id: 'page-0' }])
    const target = await observer.select(file, bob.canvasId)
    assert.deepEqual(target.state.selection, [{ id: 'page-1' }])
    await assert.rejects(observer.select(file), /More than one/)
    const pending = observer.call(target, 'get_app_state', {}, {})
    const command = await api.receive(b, 'bob', 'next')
    await api.receive(b, 'bob', 'result', { id: command.id, result: 'B' })
    assert.equal((await pending).value, 'B')
    const writes = await Promise.all([
      api.receive(a, 'alice', 'save', renamePage(alice, 'Window A')),
      api.receive(b, 'bob', 'save', renamePage(bob, 'Window B')),
    ])
    assert.deepEqual([...writes].sort(), [0, 7])
    const disk = await readFile(file, 'utf8')
    assert.equal(JSON.parse(disk).children[0].name, writes[0] === 0 ? 'Window A' : 'Window B')
    const loser = writes[0] === 0 ? [b, second, 'bob'] : [a, first, 'alice']
    const previous = await api.receive(loser[0], loser[2], 'history')
    assert.equal(previous.openRevision, alice.revision)
    assert.equal(previous.current.revision, revisionOf(disk))
    const reopened = await api.receive(loser[0], 'resumed', 'load', {}, loser[1])
    assert.equal(reopened.revision, revisionOf(disk))
    console.log('Two panels: two selections, targeted relay call, concurrent saves returned 0/7, losing view reopened the winning revision')
  }
  await api.closeSidebar(first)
  await api.closeSidebar(second)
  return file
}

async function capacityEdges(api) {
  const panel = await api.sidebar()
  const escaped = JSON.stringify({ version: '2.25', children: [], note: '"'.repeat(9_000_000) })
  const oversized = await api.open(panel, await fixture(drafts, 'escaped.pen', escaped))
  assert.ok(Buffer.byteLength(escaped) < limit)
  const loaded = await api.sendCanvas(oversized, 'reader', 'load', {}, panel)
  assert.equal(loaded.status, original ? 200 : 413)
  if (original) assert.equal(loaded.data.value.content, escaped)
  else assert.match(loaded.data.error, /32 MiB/)
  console.log(`Escaped JSON: file ${Buffer.byteLength(escaped)} bytes, native writable load HTTP ${loaded.status}`)
  if (!original) {
    const base = { version: '2.25', fileToken: randomUUID(), children: [{ id: 'frame', type: 'frame', name: 'Boundary' }], note: '画' }
    const file = await fixture(drafts, 'boundary.pen', JSON.stringify(base))
    const binding = await api.open(panel, file)
    const client = 'boundary'
    const { fileURI } = await api.receive(binding, client, 'load', {}, panel)
    const baseSize = Buffer.byteLength(JSON.stringify({ action: 'save', client, fileURI, content: JSON.stringify(base) }))
    const atSize = bytes => ({ fileURI, content: JSON.stringify({ ...base, note: base.note + 'a'.repeat(bytes - baseSize) }) })
    for (const length of [limit - 1, limit]) {
      const fields = atSize(length)
      assert.equal(Buffer.byteLength(JSON.stringify({ action: 'save', client, ...fields })), length)
      assert.equal(await api.receive(binding, client, 'save', fields), 0)
    }
    const before = revisionOf(await readFile(file))
    assert.equal((await api.receive(binding, client, 'load', {}, panel)).revision, before)
    const tooBig = await api.sendCanvas(binding, client, 'save', atSize(limit + 1))
    assert.equal(tooBig.status, 413)
    assert.match(tooBig.data.error, /32 MiB/)
    assert.equal(revisionOf(await readFile(file)), before)
    assert.equal(await api.receive(binding, client, 'save', { fileURI, content: JSON.stringify(base) }), 0)
    console.log(`Native save envelopes ${limit - 1}/${limit}/${limit + 1} bytes: saved/saved/HTTP 413. Exact-boundary file reopened, rejected growth left disk unchanged, subsequent smaller edit saved`)
  }
  await api.closeSidebar(panel)
}

async function documentIdentity(api) {
  const panel = await api.sidebar()
  const file = await fixture(drafts, 'precise.pen', template)
  const copy = await api.host(panel, 'duplicate_board', { file_path: file })
  assert.equal(copy.ok, true, copy.error)
  const duplicate = await readFile(copy.file, 'utf8')
  assert.match(duplicate, /"externalId":\s*9007199254740993\b/)
  if (original) assert.equal(duplicate, template)
  else assert.notEqual(JSON.parse(duplicate).fileToken, templateToken)
  const system = await api.host(panel, 'open_live_canvas_design_system', { system_id: 'penx-blueprint', open_files: [] })
  const style = await api.host(panel, 'create_live_canvas_draft', { style_id: 'penx-blueprint', style_platform: 'web', open_files: [] })
  const derived = await Promise.all([system.file, style.file].map(path => readFile(path, 'utf8')))
  const tokens = new Set([templateToken, ...derived.map(text => JSON.parse(text).fileToken)])
  assert.equal(tokens.size, original ? 1 : 3)
  for (const text of derived) assert.match(text, original ? /"externalId":\s*9007199254740992\b/ : /"externalId":\s*9007199254740993\b/)
  const precise = await api.open(panel, file)
  const response = await api.sendCanvas(precise, 'native', 'load', {}, panel)
  if (original) {
    assert.equal(response.status, 200)
    assert.equal(await api.receive(precise, 'native', 'save', renamePage(response.data.value, 'New title')), 0)
    assert.match(await readFile(file, 'utf8'), /"externalId":\s*9007199254740992\b/)
  } else {
    assert.equal(response.status, 422)
    assert.match(response.data.error, /精度/)
    assert.equal(await readFile(file, 'utf8'), template)
    const good = JSON.stringify({ version: '2.25', children: [{ type: 'frame', id: 'f', name: 'Safe' }] })
    const plain = await fixture(drafts, 'plain.pen', good)
    const binding = await api.open(panel, plain)
    const loaded = await api.receive(binding, 'native', 'load', {}, panel)
    const repeated = '{"children":[],"meta":{"a":1,"\\u0061":2}}'
    for (const content of [template, repeated]) {
      assert.equal((await api.sendCanvas(binding, 'native', 'save', { fileURI: loaded.fileURI, content })).status, 422)
      assert.equal(await readFile(plain, 'utf8'), good)
    }
    for (const content of [template, repeated]) {
      await writeFile(plain, content)
      const patch = await api.sendCanvas(binding, 'native', 'begin-patch', { savedRevision: revisionOf(content) })
      assert.equal(patch.status, 422)
      assert.equal((await api.sendCanvas(binding, 'other', 'load', {}, panel)).status, 422)
      assert.equal(await readFile(plain, 'utf8'), content)
      assert.equal(await api.receive(binding, 'native', 'save', renamePage(loaded, 'Other title')), 7)
      assert.equal(await readFile(plain, 'utf8'), content)
    }
  }
  console.log(`Copy and template identity: ${original ? 'duplicate and both drafts inherited token; native / template edits rounded externalId to 9007199254740992' : 'fresh tokens and 9007199254740993 preserved; native load, save and property refresh guarded with HTTP 422'}`)
  await api.closeSidebar(panel)
}

async function leases(api) {
  const first = await api.sidebar()
  const second = await api.sidebar()
  const manager = await api.sidebar()
  const file = await fixture(drafts, 'lease.pen', JSON.stringify({ version: '2.25', children: [{ type: 'frame', id: 'frame' }] }))
  const a = await api.open(first, file)
  await api.receive(a, 'old', 'load', {}, first)
  await api.heartbeat(first, [file])
  const rename = () => api.host(manager, 'rename_board', { file_path: file, name: 'renamed.pen' })
  assert.equal((await rename()).ok, false)
  if (original) {
    await delay(31_000)
    assert.equal((await rename()).ok, false)
    await api.closeSidebar(first)
    assert.equal((await rename()).ok, true)
    console.log('Lost sidebar: rename still blocked after 31 real seconds, then succeeded immediately after explicit closure')
  } else {
    const b = await api.open(second, file)
    await api.receive(b, 'other', 'load', {}, second)
    await api.heartbeat(second, [file])
    let now = performance.now()
    if (!mode) clock = mock.method(performance, 'now', () => now)
    const advance = async ms => { if (clock) now += ms; else await delay(ms) }
    await api.receive(a, 'old', 'disconnect', { keepPanel: true })
    await advance(15_000)
    await api.receive(a, 'back', 'load', {}, first)
    await api.heartbeat(second, [file])
    await advance(16_000)
    assert.equal((await rename()).ok, false)
    await api.receive(b, 'resumed', 'load', {}, second)
    await advance(15_000)
    assert.equal((await rename()).ok, false)
    const expired = await api.sendCanvas(a, 'back', 'history')
    assert.equal(expired.status, 404)
    assert.equal(expired.data.code, 'canvas_session_changed')
    await api.receive(b, 'resumed', 'history')
    await advance(30_001)
    const renamed = await rename()
    assert.equal(renamed.ok, true, renamed.error)
    assert.ok((await stat(renamed.file)).isFile())
    assert.equal((await api.sendCanvas(b, 'resumed', 'history')).status, 404)
    const renewed = await api.open(first, renamed.file)
    await api.receive(renewed, 'after-expiry', 'load', {}, first)
    await api.heartbeat(first, [renamed.file])
    await advance(30_000)
    const again = await api.host(manager, 'rename_board', { file_path: renamed.file, name: 'reopened.pen' })
    assert.equal(again.ok, true, again.error)
    const fresh = await api.open(first, again.file)
    await api.receive(fresh, 'reopened', 'load', {}, first)
    await api.closeSidebar(first)
    assert.equal((await api.host(manager, 'rename_board', { file_path: again.file, name: 'closed.pen' })).ok, true)
    console.log(`Panel leases (${mode ? 'real clock' : 'controlled monotonic clock'}): reconnect in grace; workspace retained tab during editor reconnect; one active holder blocked rename; last holder expired at 30 seconds and rename succeeded; explicit closure released immediately`)
  }
  await api.closeSidebar(second)
  await api.closeSidebar(manager)
  clock?.mock.restore()
  clock = undefined
}

async function browserHandoff(api, file) {
  const binding = await api.browser(file)
  assert.equal((await api.browser(file)).id, binding.id)
  await api.receive(binding, 'old-browser', 'load')
  await api.receive(binding, 'new-browser', 'load')
  const replaced = await api.sendCanvas(binding, 'old-browser', 'history')
  assert.equal(replaced.status, 409)
  if (!original) assert.equal(replaced.data.code, 'canvas_session_changed')
  await api.receive(binding, 'new-browser', 'history')
  await api.receive(binding, 'new-browser', 'release')
}

async function historyPreview(api, file) {
  const binding = await api.browser(file)
  const receive = (action, fields) => api.receive(binding, 'reader', action, fields)
  const older = await receive('load')
  await mkdir(join(drafts, '.penx-history', basename(file)), { recursive: true })
  assert.equal(await receive('save', renamePage(older, 'Tracked edit')), 0)
  const live = await receive('load')
  assert.ok((await receive('history')).versions.some(version => version.revision === older.revision))
  const changed = renamePage(live, 'Edit before preview')
  await writeFile(file, changed.content)
  const savedRevision = revisionOf(changed.content)
  await receive('history-preview', { revision: 'invalid' })
  const patch = await receive('begin-patch', { savedRevision })
  assert.deepEqual(patch.updates, [{ id: 'page-0', set: { name: 'Edit before preview' } }])
  assert.equal(await receive('save', changed), 0)

  await receive('history-preview', { revision: older.revision })
  assert.equal(await receive('finish-patch', { patchToken: patch.token, completed: true }), null)
  assert.equal((await receive('history')).openRevision, live.revision)
  const canvas = bridge.state?.get(binding.id).canvas
  if (canvas) assert.equal(canvas.openData, null)
  assert.equal(await receive('save', changed), 4)
  assert.equal(await receive('begin-patch', { savedRevision }), null)

  await receive('load', { previewRevision: older.revision })
  if (canvas) assert.equal(canvas.openData, null)
  const bytes = Buffer.from(await receive('history-snapshot', { revision: older.revision }), 'base64')
  assert.equal(revisionOf(bytes), older.revision)
  assert.equal(await receive('save', changed), 4)

  const current = await receive('load')
  assert.equal(current.revision, savedRevision)
  const next = renamePage(current, 'Edit after preview')
  await writeFile(file, next.content)
  const nextRevision = revisionOf(next.content)
  const resumed = await receive('begin-patch', { savedRevision: nextRevision })
  assert.deepEqual(resumed.updates, [{ id: 'page-0', set: { name: 'Edit after preview' } }])
  assert.equal(await receive('save', next), 0)
  assert.equal(await receive('finish-patch', { patchToken: resumed.token, completed: true }), nextRevision)
  await receive('release')
}

async function nativeSvgPreview(api) {
  const name = 'native icon.svg'
  const svg = color => `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14"><svg viewBox="0 0 16 16"><path fill="${color}" d="M0 0H8V8H0Z"/></svg></svg>`
  const source = svg('#0f1115')
  const icon = await fixture(drafts, name, source)
  const unreferenced = await fixture(drafts, 'raw.svg', source)
  const missing = join(drafts, 'missing.svg')
  const board = { version: '2.25', children: [{ type: 'frame', id: 'preview', width: 14, height: 14,
    fill: [{ type: 'image', url: '$icon', mode: 'stretch' }] }], variables: {
    icon: { type: 'string', value: name.replace(' ', '%20') },
  } }
  const file = await fixture(drafts, 'native-svg.pen', JSON.stringify(board))
  const binding = await api.browser(file)
  const receive = (action, fields) => api.receive(binding, 'svg-reader', action, fields)
  const opened = await receive('load')
  const getAsset = (path, imagePreview = true) => receive('read-asset', { path: pathToFileURL(path).href, imagePreview })
  const raw = Buffer.from(source).toString('base64')
  assert.equal(await getAsset(icon, false), raw)
  assert.equal(await getAsset(unreferenced), raw)
  assert.equal(await getAsset(missing), null)
  if (await findBrowser()) {
    function checkPng(encoded, rgb) {
      const { width, height, data } = PNG.sync.read(Buffer.from(encoded, 'base64'))
      assert.equal(width, 42)
      assert.equal(height, 42)
      assert.deepEqual([...data.subarray((width * 4 + 4) * 4, (width * 4 + 4) * 4 + 4)], [...rgb, 255])
      assert.equal(data[(width * 37 + 37) * 4 + 3], 0)
    }
    const [first, repeat] = await Promise.all([getAsset(icon), getAsset(icon)])
    checkPng(first, [15, 17, 21])
    assert.equal(repeat, first)
    assert.equal(await readFile(icon, 'utf8'), source)
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(board))

    // Replacing source bytes at the same URL must bypass the previous content-keyed preview.
    const replacement = svg('#063514')
    await writeFile(icon, replacement)
    checkPng(await getAsset(icon), [6, 53, 20])
    assert.equal(await getAsset(icon, false), Buffer.from(replacement).toString('base64'))

    await mkdir(join(drafts, '.penx-history', basename(file)), { recursive: true })
    const current = { ...board, children: [{ ...board.children[0], fill: '#fff' }] }
    assert.equal(await receive('save', { fileURI: opened.fileURI, content: JSON.stringify(current) }), 0)
    assert.equal(await getAsset(icon), Buffer.from(replacement).toString('base64'))
    await receive('load', { previewRevision: opened.revision })
    checkPng(await getAsset(icon), [6, 53, 20])
  } else console.log('SVG pixel checks skipped because Chrome or Chromium is unavailable')
  await receive('release')
}

async function queueResults(serialQueue) {
  const serial = serialQueue()
  const document = { content: 'canvas' }
  const failure = new Error('rejected operation')
  const first = serial(() => document)
  const failed = serial(previous => {
    assert.equal(previous, undefined)
    throw failure
  })
  const next = serial(() => 'ready')
  assert.equal(await first, document)
  await assert.rejects(failed, error => error === failure)
  assert.equal(await next, 'ready')
}

try {
  await mkdir(drafts, { recursive: true })
  await mkdir(join(runtime, 'design-kit'), { recursive: true })
  await fixture(join(runtime, 'design-kit'), 'penx-blueprint.lib.pen', template)
  await symlink(join(root, 'node_modules'), join(temporary, 'node_modules'))
  if (mode) {
    bridge = await startPackage()
    if (!original) {
      const { Registry } = await bundle("export { Registry } from './src/host/registry'", 'observer')
      observer = new Registry()
    }
  } else {
    await symlink(join(root, '../penx_live.html'), join(runtime, 'penx_live.html'))
    const source = await bundle("export { startBridge } from './src/host/server'; export { Registry } from './src/host/registry'; export { serialQueue } from './src/host/queue'", 'server')
    await queueResults(source.serialQueue)
    startBridge = source.startBridge
    bridge = await startBridge(runtime)
    observer = new source.Registry()
  }
  const api = protocol(bridge.handshake)
  const file = await capacityAndWindows(api)
  await capacityEdges(api)
  await documentIdentity(api)
  await leases(api)
  await browserHandoff(api, file)
  if (!original) {
    await historyPreview(api, file)
    await nativeSvgPreview(api)
  }
  if (startBridge) {
    independent = await startBridge(runtime, { standalone: true })
    const standalone = protocol(independent.handshake, { origin: independent.handshake.baseUrl })
    const binding = await standalone.browser(file)
    const loaded = await standalone.receive(binding, 'independent', 'load')
    assert.equal(await standalone.receive(binding, 'independent', 'save', renamePage(loaded, 'Standalone save')), 0)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).children[0].name, 'Standalone save')
  }
  console.log(`${original ? 'Original archive controls' : 'Native bridge regressions'}: PASS`)
} finally {
  clock?.mock.restore()
  await independent?.close()
  await observer?.close()
  await bridge?.close()
  await rm(temporary, { recursive: true, force: true })
}
