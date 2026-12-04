import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = await realpath(await mkdtemp('/tmp/penx-home-import-'))
process.env.PENX_WORKSPACE_STATE_DIR = join(dir, 'state')
process.env.PENX_LIVE_RUNTIME_DIR = join(dir, 'relay')
const drafts = join(dir, 'state/Drafts')
const requests = []
let exportRequest
const held = new Map()
const fixture = createServer((req, res) => {
  if (req.url === '/panel') {
    res.setHeader('content-type', 'text/html')
    res.end('<!doctype html><body style="margin:0"><iframe title="PenX" style="width:100vw;height:100vh;border:0"></iframe>')
    return
  }
  const respond = () => { res.setHeader('content-type', 'text/html'); res.end('<title>Review</title><h1>Review build 81</h1>') }
  if (held.has(req.url)) { const { arrived, release } = held.get(req.url); arrived.resolve(); release.promise.then(respond); return }
  respond()
})
let bridge, browser
try {
  const entry = join(dir, 'bridge.mjs')
  await symlink(join(root, 'dsh-plugin/node_modules'), join(dir, 'node_modules'))
  await build({ entryPoints: [join(root, 'dsh-plugin/src/host/server.ts')], bundle: true, packages: 'external', format: 'esm', platform: 'node', target: 'node22', outfile: entry })
  const { startBridge } = await import(pathToFileURL(entry))
  bridge = await startBridge(root)
  const { baseUrl, homeToken } = bridge.handshake
  async function request(path, token, body, method = 'POST') {
    const res = await fetch(baseUrl + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  const sidebar = async () => (await request('/v1/sidebar', homeToken, { token: 'new' })).body
  const closeSidebar = view => request('/v1/sidebar', homeToken, { token: view.token }, 'DELETE')
  const host = (view, name, args) => request('/v1/host', view.token, { name, arguments: args })
  const importFrom = (view, args) => host(view, 'import_live_canvas_webpage', { open_files: [], ...args })
  const view = await sidebar()
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${fixture.address().port}`
  const frameUrl = new URL('/v1/home?host=browser', baseUrl)
  frameUrl.searchParams.set('viewId', view.viewId); frameUrl.searchParams.set('parentOrigin', origin); frameUrl.hash = view.token
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 360, height: 620 } })
  const nativeEmbed = await readFile(new URL('../../live-probe/native-embed-fixture.html', import.meta.url), 'utf8')
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if ([origin, baseUrl].includes(url.origin)) return route.continue()
    if (url.href === 'https://app.pen.dev/new?embed') return route.fulfill({ contentType: 'text/html', body: nativeEmbed })
    return route.abort('blockedbyclient')
  })
  page.on('request', request => {
    if (request.url() === baseUrl + '/v1/host' && request.postDataJSON()?.name === 'import_live_canvas_webpage') requests.push(request.postDataJSON().arguments)
    if (request.url() === baseUrl + '/v1/host' && request.postDataJSON()?.name === 'export_live_canvas_component') exportRequest = request.postDataJSON().arguments
  })
  await page.goto(origin + '/panel')
  await page.locator('iframe').evaluate((frame, url) => { frame.src = url }, frameUrl.href)
  const panel = page.frameLocator('iframe').first()
  const dialog = panel.locator('#web-import-dialog')
  const select = () => panel.locator('#home-web-import').click()
  const submit = dialog.locator('[type="submit"]')
  const status = dialog.locator('#web-import-status')
  async function confirm(text) { await status.filter({ hasText: text }).waitFor({ timeout: 60_000 }) }
  async function waitNavigation(arrived) {
    const timeout = new AbortController()
    try { await Promise.race([arrived.promise, delay(30_000, undefined, { signal: timeout.signal }).then(() => { throw new Error('Anonymous capture never reached its test page') })]) }
    finally { timeout.abort() }
  }

  const captureFile = join(dir, 'signed-in.penx-capture.json')
  const url = 'https://fixture.invalid/private'
  const rect = { x: 0, y: 0, w: 300, h: 160 }
  const asset = 'https://penx-assets.invalid/test.png'
  const textNode = { tag: '#text', rect: { x: 0, y: 10, w: 180, h: 24 }, text: 'Signed-in build', foreground: true, isTextLeaf: true,
    style: { color: '#000000', fontSize: '18px', fontFamily: 'Arial' }, children: [] }
  const capture = { format: 'penx-page-capture', version: 1, title: 'Build', url, warnings: [], payload: { version: 1, fonts: [],
    images: [{ url: asset, contentType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' }], snapshot: { url, scope: 'viewport', textVisibility: 'hit-test-v1', dpr: 1, viewport: { w: 300, h: 160 },
      root: { tag: 'body', rect, style: { backgroundColor: '#ffffff' }, children: [textNode, { tag: 'img', rect: { x: 8, y: 90, w: 40, h: 40 }, style: {}, imageSrc: asset, children: [] }] } } } }
  await writeFile(captureFile, JSON.stringify(capture))
  await panel.getByRole('button', { name: '从网页导入', exact: true }).waitFor()
  assert.equal(await panel.locator('#home-current-page-import').count(), 0)
  assert.equal((await request('/v1/host-capture', view.token, { capture })).status, 404)
  assert.equal((await importFrom(view, { capture })).status, 400)
  await select()
  const geometry = await dialog.evaluate(el => ({ width: el.clientWidth, contents: el.scrollWidth, right: el.getBoundingClientRect().right, viewport: innerWidth }))
  assert.ok(geometry.contents <= geometry.width && geometry.right <= geometry.viewport, JSON.stringify(geometry))
  assert.equal(await dialog.locator('#web-import-expected').getAttribute('maxlength'), '256')
  await dialog.locator('#web-import-url').fill(captureFile)
  await dialog.locator('#web-import-expected').fill('Wrong state')
  await submit.click(); await confirm('blocked')
  assert.match(await status.innerText(), /没有找到指定文字/)
  assert.equal(bridge.state.sessions.size, 0)
  assert.deepEqual(await readdir(drafts), [])
  await dialog.locator('#web-import-expected').fill(textNode.text)
  await submit.click(); await confirm('verified')
  assert.match(await status.innerText(), /预览 300 × 160，可编辑文字图层 1 个/)
  assert.equal(bridge.state.sessions.size, 1)
  const file = join(drafts, 'fixture.invalid.pen')
  const document = await readFile(file, 'utf8')
  const image = document.match(/penx-assets-[\w-]+\/image-1\.png/u)?.[0]
  assert.ok(image); assert.ok((await readFile(join(drafts, image))).length > 24)
  assert.deepEqual(requests.at(-1), { capture_file: captureFile, expected_text: textNode.text, open_files: [] })
  await submit.click(); await dialog.waitFor({ state: 'hidden' })
  await verifyComponentExport(document)
  await panel.locator('#home-button').click(); await select()
  await dialog.locator('#web-import-url').fill(origin + '/public')
  await dialog.locator('#web-import-expected').fill('Review build 81')
  await submit.click(); await confirm('partial')
  assert.match(await status.innerText(), /预览 1440 × 900，可编辑文字图层/)
  const compatible = await importFrom(view, { url: origin + '/public' })
  assert.equal(compatible.body.result.status, 'needs_confirmation'); assert.equal(basename(compatible.body.result.file), '127.0.0.1 2.pen')
  assert.ok(compatible.body.result.url && compatible.body.result.token)
  const full = Array.from({ length: 12 }, (_, i) => join(dir, `tab-${i}.pen`))
  assert.equal((await importFrom(view, { capture_file: captureFile, open_files: full })).status, 400)
  assert.equal((await importFrom(view, { capture_file: captureFile, url })).status, 400)
  const gone = await importFrom(view, { capture_file: join(dir, 'missing.penx-capture.json') })
  assert.equal(gone.status, 400); assert.match(gone.body.error, /无法读取/)

  await submit.click(); await panel.locator('#home-button').click(); await select()
  const uiNavigation = { arrived: Promise.withResolvers(), release: Promise.withResolvers() }
  held.set('/cancel-button', uiNavigation)
  await dialog.locator('#web-import-url').fill(origin + '/cancel-button')
  await submit.click(); await waitNavigation(uiNavigation.arrived)
  await dialog.getByRole('button', { name: '取消导入' }).click(); await confirm('取消')
  uiNavigation.release.resolve()
  await dialog.getByRole('button', { name: '返回' }).waitFor({ timeout: 30_000 })
  assert.ok(await submit.isEnabled())

  // Hold a navigation until the workspace has closed or filled its remaining tab slots.
  for (const action of ['cancel', 'capacity']) {
    const other = await sidebar()
    const route = `/wait-${action}`, arrived = Promise.withResolvers(), release = Promise.withResolvers()
    held.set(route, { arrived, release })
    const saving = importFrom(other, { url: origin + route })
    await waitNavigation(arrived)
    assert.equal((await importFrom(view, { capture_file: captureFile })).status, 409)
    const update = await host(other, 'poll_live_canvas_workspace', { view_id: other.viewId, token: other.token, files: action === 'cancel' ? [] : full,
      active_file: null, close: action === 'cancel' })
    assert.equal(update.status, 200)
    release.resolve()
    const outcome = await saving
    assert.equal(outcome.status, action === 'cancel' ? 409 : 400, JSON.stringify(outcome))
  }
  const importing = await sidebar(), separate = await sidebar()
  const navigation = { arrived: Promise.withResolvers(), release: Promise.withResolvers() }
  held.set('/delete-sidebar', navigation)
  const pending = importFrom(importing, { url: origin + '/delete-sidebar' })
  await waitNavigation(navigation.arrived)
  assert.equal((await closeSidebar(separate)).status, 200)
  assert.equal((await closeSidebar(separate)).status, 200)
  assert.equal((await importFrom(view, { capture_file: captureFile })).status, 409)
  assert.equal((await closeSidebar(importing)).status, 200)
  const cancelled = await Promise.race([pending, delay(5000, null, { ref: false })])
  assert.equal(cancelled?.status, 409, 'closing the owning sidebar must cancel a blocked navigation before it responds')
  assert.match(cancelled.body.error, /取消/)
  navigation.release.resolve()
  assert.equal((await readdir(drafts)).filter(f => f.endsWith('.pen')).length, 3)
  assert.ok(!(await readdir(drafts)).some(f => f.startsWith('.web-import-stage-')))

  async function verifyComponentExport(imported) {
    const importedFrame = JSON.parse(imported).children.find(node => node.type === 'frame')
    assert.ok(importedFrame?.id, 'the imported draft must have a selectable PenX frame')
    const native = panel.frameLocator('.editor-view:not([inert]) iframe[data-penx-document-ready="true"]').first()
    await native.locator('textarea').waitFor()
    await native.locator('textarea').evaluate((_textarea, { id, name, type }) => window.fixture.select([{ id, type, name }]), importedFrame)
    await panel.getByRole('group', { name: 'PenX 画板工具' }).getByRole('button', { name: '导出开发组件' }).click()
    const exportDialog = panel.getByRole('dialog', { name: '导出开发组件' })
    await exportDialog.waitFor()
    const componentOut = join(dir, 'fixture.invalid.components')
    await exportDialog.getByRole('textbox').fill(dir)
    await exportDialog.getByRole('button', { name: '导出组件' }).click()
    const finished = exportDialog.getByRole('status').filter({ hasText: /已导出|导出没有完成/ })
    await finished.waitFor({ timeout: 30_000 })
    assert.match(await finished.innerText(), /已导出 1 个组件/)
    const manifest = JSON.parse(await readFile(join(componentOut, 'manifest.json'), 'utf8'))
    assert.equal(manifest.format, 'component')
    assert.equal(manifest.revision, exportRequest.expected_revision)
    assert.equal(manifest.nodes[0].id, importedFrame.id)
    assert.deepEqual(exportRequest.node_ids, [importedFrame.id])
    assert.equal(exportRequest.output_parent_directory, dir)
    await exportDialog.getByRole('button', { name: '关闭' }).click()
    const exportCommand = 'export_live_canvas_component'
    const strayOutput = join(dir, 'wrong-output')
    const wrongView = await sidebar()
    const exact = { ...exportRequest, output_name: basename(strayOutput) }
    assert.equal((await host({ token: homeToken }, exportCommand, exact)).status, 403)
    assert.equal((await host(wrongView, exportCommand, exact)).status, 409)
    assert.equal((await host(view, exportCommand, { ...exact, expected_revision: 'stale' })).status, 409)
    assert.equal((await host(view, exportCommand, { ...exact, node_ids: ['another-id'] })).status, 409)
    assert.ok(!(await readdir(dir)).includes(basename(strayOutput)))
  }

  console.log('Home import passed: URL and capture-file imports, blocked retry, editable layers and assets, duplicate naming, cancellation and tab limit, removed manual DSH capture route, and selected-layer component export authorization.')
} finally {
  for (const item of held.values()) item.release.resolve()
  await browser?.close()
  await bridge?.close()
  fixture.closeAllConnections()
  if (fixture.listening) await new Promise(resolve => fixture.close(resolve))
  await rm(dir, { recursive: true, force: true })
}
