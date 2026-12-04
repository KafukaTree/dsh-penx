import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(new URL('../dsh-plugin/package.json', import.meta.url))
const { build } = require('esbuild')
const { chromium } = require('playwright-core')
const embedUrl = 'https://app.pen.dev/new?embed'
const embed = await readFile(new URL('native-embed-fixture.html', import.meta.url), 'utf8')
const dir = await realpath(await mkdtemp('/tmp/penx-native-'))
process.env.PENX_WORKSPACE_STATE_DIR = join(dir, 'state')
process.env.PENX_LIVE_RUNTIME_DIR = join(dir, 'relay')

let bridge, browser, parentUrl
const parent = createServer((_, response) => {
  response.setHeader('content-type', 'text/html')
  response.end('<body style="margin:0"><iframe style="width:100vw;height:100vh;border:0"></iframe>')
})

before(async () => {
  await new Promise(resolve => parent.listen(0, '127.0.0.1', resolve))
  parentUrl = `http://127.0.0.1:${parent.address().port}`
  const entry = join(dir, 'bridge.mjs')
  await symlink(join(root, 'dsh-plugin/node_modules'), join(dir, 'node_modules'))
  await build({ entryPoints: [join(root, 'dsh-plugin/src/host/server.ts')], outfile: entry, bundle: true,
    packages: 'external', platform: 'node', format: 'esm', target: 'node22' })
  const { startBridge } = await import(pathToFileURL(entry))
  bridge = await startBridge(root)
  browser = await chromium.launch({ channel: 'chrome' })
})

after(async () => {
  await browser?.close()
  await bridge?.close()
  parent.closeAllConnections()
  await new Promise(resolve => parent.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const content = name => JSON.stringify({ version: '2.25', children: [{ id: 'frame', type: 'frame', name, width: 280, height: 160 }] })
const nameOf = text => JSON.parse(text).children[0].name

async function openPanel(t, name, options = {}) {
  const { baseUrl, homeToken } = bridge.handshake
  const res = await fetch(`${baseUrl}/v1/sidebar`, { method: 'POST', headers: { authorization: `Bearer ${homeToken}`, 'content-type': 'application/json' }, body: '{"token":"new"}' })
  assert.equal(res.status, 200)
  const view = await res.json()
  const page = await browser.newPage({ viewport: { width: 1040, height: 760 }, serviceWorkers: 'block' })
  t.after(() => page.close())
  page.setDefaultTimeout(5000)
  const file = join(dir, `${name}.pen`)
  await mkdir(join(dir, '.penx-history', basename(file)), { recursive: true })
  await writeFile(file, options.document ?? content('Original'))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.href === embedUrl) return route.fulfill({ contentType: 'text/html', body: options.editor?.() ?? embed })
    if (url.origin === baseUrl || url.origin === parentUrl) return route.continue()
    return route.abort('blockedbyclient')
  })
  const frameUrl = new URL('/v1/home?host=browser', baseUrl)
  frameUrl.searchParams.set('viewId', view.viewId)
  frameUrl.searchParams.set('parentOrigin', parentUrl)
  frameUrl.hash = view.token
  await page.goto(parentUrl)
  await page.locator('iframe').evaluate((el, url) => { el.src = url }, frameUrl.href)
  const panel = page.frameLocator('iframe').first()
  await panel.locator('#workspace-home').waitFor()
  const open = () => page.locator('iframe').evaluate((el, { file, baseUrl }) => el.contentWindow.postMessage({ type: 'penx:open', file }, baseUrl), { file, baseUrl })
  await open()
  const tab = panel.locator('.file-tab').filter({ hasText: basename(file) })
  await tab.waitFor()
  const close = tab.getByRole('button', { name: `关闭 ${basename(file)}` })
  const active = panel.locator('.editor-view:not([inert])')
  const stage = active.locator('.editor-stage')
  const native = stage.locator(`iframe[src="${embedUrl}"]:not([data-staged])`).contentFrame()
  const field = native.getByRole('textbox', { name: 'Document JSON' })
  const write = () => field.evaluate(() => window.fixture.write())
  const tools = panel.getByRole('group', { name: 'PenX 画板工具' })
  const copy = tools.getByRole('button', { name: '下载修改副本' })
  const status = active.locator('.editor-cover output')
  const refresh = tools.getByRole('button', { name: '刷新画板' })
  const disk = async () => nameOf(await readFile(file, 'utf8'))
  const ready = () => stage.locator('iframe[data-penx-document-ready="true"]').waitFor()
  return { page, panel, stage, active, tools, field, write, copy, close, status, refresh, ready, tab, open, disk, file }
}

// The native protocol fixture holds edits in its textarea until the host requests a save.
// Only the iframe response is substituted. The actual shell, postMessage port and bridge run in Chrome.
test('the workspace bar clips the rounded native toolbar groups across the full width', async t => {
  const { page, panel, tab, refresh, ready } = await openPanel(t, 'Viewport')
  await ready()
  const editor = panel.locator('.editor-stage iframe:not([data-staged])')
  const settings = panel.getByRole('button', { name: '面板设置' })
  const settingsDialog = panel.getByRole('dialog', { name: '面板设置' })
  const panelFrame = await (await page.locator('iframe').first().elementHandle()).contentFrame()
  for (const width of [1040, 360]) {
    await page.setViewportSize({ width, height: 760 })
    // The embedded panel applies its scale in a ResizeObserver after the top-level viewport changes.
    await panelFrame.waitForFunction(width => innerWidth === width &&
      document.querySelector('.editor-stage iframe:not([data-staged])')?.clientWidth >= 400, width)
    const geometry = await editor.evaluate(frame => {
      const rowBottom = document.querySelector('#workspace-bar').getBoundingClientRect().bottom
      const settings = document.querySelector('#panel-settings').getBoundingClientRect()
      const rect = frame.getBoundingClientRect()
      const scale = rect.width / frame.clientWidth
      const nativeHit = (x, y) => document.elementFromPoint(rect.left + x * scale, rect.top + y * scale) === frame
      return { rowBottom, top: rect.top, bottom: rect.bottom, right: rect.right, height: innerHeight,
        width: innerWidth, logicalWidth: frame.clientWidth, canvasTop: rect.top + 46 * scale,
        settingsInset: innerWidth - settings.right,
        titleHit: [25, frame.clientWidth / 2, frame.clientWidth - 64].some(x => nativeHit(x, 26)),
        groupEdgeHit: [40, frame.clientWidth / 2, frame.clientWidth - 40].some(x => nativeHit(x, 43)),
        actionsHit: [frame.clientWidth - 34, frame.clientWidth - 26].some(x => nativeHit(x, 26)),
        firstRowHit: [1, innerWidth / 2, innerWidth - 1].every(x => document.elementFromPoint(x, rowBottom + 1) === frame) }
    })
    assert.ok(Math.abs(geometry.settingsInset - 16) < 1)
    assert.ok(Math.abs(geometry.canvasTop - geometry.rowBottom) < 1)
    assert.ok(Math.abs(geometry.bottom - geometry.height) < 1)
    assert.ok(Math.abs(geometry.right - geometry.width) < 1)
    assert.ok(geometry.logicalWidth >= 400)
    assert.equal(geometry.titleHit, false)
    assert.equal(geometry.groupEdgeHit, false)
    assert.equal(geometry.actionsHit, false)
    assert.equal(geometry.firstRowHit, true)
    await refresh.click({ trial: true })
    await settings.click()
    await settingsDialog.waitFor()
    const offsets = await settingsDialog.evaluate(dialog => {
      const button = document.querySelector('#panel-settings').getBoundingClientRect()
      const box = dialog.getBoundingClientRect()
      return { top: box.top - button.bottom, right: button.right - box.right }
    })
    assert.ok(Math.abs(offsets.top - 8) < 1)
    assert.ok(Math.abs(offsets.right - 1) < 1)
    await settingsDialog.getByRole('button', { name: '完成' }).click()
    await panel.locator('#home-button').click()
    await refresh.waitFor({ state: 'hidden' })
    assert.equal(await editor.evaluate(frame => frame.getBoundingClientRect().top), geometry.top)
    assert.equal(await editor.evaluate(frame => frame.getBoundingClientRect().bottom), geometry.bottom)
    await tab.getByRole('tab').click()
    await ready()
    await refresh.waitFor()
  }
})

test('transport failure keeps the latest native input downloadable and editable', async t => {
  const { page, active, tab, field, write, copy, close, refresh, status, ready, disk } = await openPanel(t, 'Transport')
  await ready()
  const attempts = []
  let offline = true
  await page.route('**/v1/canvas/*/bridge', async route => {
    const message = route.request().postDataJSON()
    if (message.action === 'save') {
      attempts.push(nameOf(message.content))
      if (offline) return route.abort('connectionfailed')
    }
    return route.fallback()
  })
  await field.fill(content('Write failed'))
  assert.match((await write()).error?.message ?? '', /fetch/i)
  await copy.waitFor()
  await field.fill(content('Typed after failure'))
  const download = page.waitForEvent('download')
  await copy.click()
  assert.equal(nameOf(await readFile(await (await download).path(), 'utf8')), 'Typed after failure')
  assert.deepEqual(attempts, ['Write failed'])
  await refresh.click()
  await status.filter({ hasText: '保存未获确认' }).waitFor()
  await close.click()
  await active.locator('.editor-stage:not([inert])').waitFor()
  await tab.locator('.close-tab:enabled').waitFor()
  assert.equal(nameOf(await field.inputValue()), 'Typed after failure')
  assert.equal(await disk(), 'Original')
  offline = false
  await close.click()
  await tab.waitFor({ state: 'detached' })
  assert.equal(await disk(), 'Typed after failure')
})

test('close flushes edits entered while a prior native save is in flight', async t => {
  const { page, tab, stage, field, write, close, ready, disk } = await openPanel(t, 'Close')
  await ready()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const attempts = []
  await page.route('**/v1/canvas/*/bridge', async route => {
    const message = route.request().postDataJSON()
    if (message.action === 'save') {
      attempts.push(nameOf(message.content))
      if (attempts.length === 1) { started.resolve(); await release.promise }
    }
    return route.fallback()
  })
  await field.fill(content('First edit'))
  const writing = write()
  await started.promise
  await field.fill(content('Typed before close'))
  await close.click()
  try { assert.equal(await stage.evaluate(el => el.inert), true) }
  finally { release.resolve(); await writing }
  await tab.waitFor({ state: 'detached' })
  assert.deepEqual(attempts, ['First edit', 'Typed before close'])
  assert.equal(await disk(), 'Typed before close')
})

test('failed history transition retains live edits and the original disk revision', async t => {
  const { page, tools, stage, tab, field, write, copy, close, ready, open, disk } = await openPanel(t, 'History')
  await ready()
  await field.fill(content('Saved local version'))
  assert.equal((await write()).payload, 0)
  const arrived = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  await page.route('**/v1/canvas/*/bridge', async route => {
    const { action } = route.request().postDataJSON()
    if (action === 'save') return route.fulfill({ status: 413, json: { error: '画板超出保存容量。' } })
    if (action === 'history-snapshot') { arrived.resolve(); await release.promise }
    return route.fallback()
  })
  await field.fill(content('Draft exceeding limit'))
  await tools.locator('summary[aria-label="本地版本历史"]').click()
  await tools.getByRole('button', { name: '载入', exact: true }).first().click()
  await arrived.promise
  try { assert.equal(await stage.evaluate(el => el.inert), true) }
  finally { release.resolve() }
  await copy.waitFor()
  assert.equal(nameOf(await field.inputValue()), 'Draft exceeding limit')
  assert.equal(await tools.getByRole('button', { name: '返回当前' }).count(), 0)
  assert.equal(await disk(), 'Saved local version')
  await page.unroute('**/v1/canvas/*/bridge')
  await close.click()
  await tab.waitFor({ state: 'detached' })
  await open(); await ready()
  assert.equal(nameOf(await field.inputValue()), 'Draft exceeding limit')
})

test('an unresponsive native editor exposes a retry; retry starts the same embed', async t => {
  let silent = true
  const { active, ready, field, status } = await openPanel(t, 'Handshake', { editor: () => silent ? '<title>Waiting</title>' : embed })
  await status.filter({ hasText: /刷新|重试/ }).waitFor({ timeout: 20_000 })
  silent = false
  await active.getByRole('button', { name: '重试', exact: true }).click()
  await ready()
  assert.equal(nameOf(await field.inputValue()), 'Original')
  assert.equal(await active.locator('iframe').getAttribute('src'), embedUrl)
  assert.ok(await status.isHidden())
})

test('a changed session can reconnect when clean and retains edits after a failed save', async t => {
  const { page, ready, field, write, copy, refresh, status, disk } = await openPanel(t, 'Reconnect')
  await ready()
  let mode = 'ordinary'
  let bindings = 0
  const rebound = Promise.withResolvers()
  page.on('request', request => {
    if (request.url().endsWith('/v1/host') && request.postDataJSON().name === 'choose_live_canvas_file') bindings++
    if (bindings && request.url().endsWith('/bridge') && request.postDataJSON().action === 'load') rebound.resolve()
  })
  await page.route('**/v1/canvas/*/bridge', route => {
    const { action } = route.request().postDataJSON()
    if (mode === 'ordinary' && action === 'history') return route.fulfill({ status: 409, json: { error: '普通保存冲突' } })
    if (mode === 'missing' && (action === 'history' || action === 'save')) {
      return route.fulfill({ status: 404, json: { error: '会话已变更', code: 'canvas_session_changed' } })
    }
    if (mode === 'clean' && action === 'history') {
      mode = 'available'
      return route.fulfill({ status: 409, json: { error: '会话已变更', code: 'canvas_session_changed' } })
    }
    return route.fallback()
  })
  await field.fill(content('Unsaved document'))
  await refresh.click()
  await status.filter({ hasText: '普通保存冲突' }).waitFor()
  assert.equal(bindings, 0)
  mode = 'missing'
  await refresh.click()
  await copy.waitFor()
  assert.equal(bindings, 0)
  assert.equal(nameOf(await field.inputValue()), 'Unsaved document')
  assert.equal(await disk(), 'Original')
  mode = 'available'
  assert.equal((await write()).payload, 0)
  await copy.waitFor({ state: 'hidden' })
  mode = 'clean'
  await refresh.click()
  await rebound.promise
  await ready()
  assert.equal(bindings, 1)
  assert.equal(nameOf(await field.inputValue()), 'Unsaved document')
})

test('revision conflict exports the current edit from the toolbar in a narrow panel', async t => {
  const { page, panel, active, ready, field, write, copy, disk, file } = await openPanel(t, 'Conflict')
  await ready()
  await page.setViewportSize({ width: 360, height: 760 })
  await panel.getByRole('button', { name: '面板设置' }).click()
  const settings = panel.getByRole('dialog', { name: '面板设置' })
  await settings.waitFor()
  await settings.getByRole('link', { name: '在浏览器中打开（含 pen.dev 原生设置）' }).waitFor()
  await settings.getByRole('button', { name: '完成' }).click()
  await settings.waitFor({ state: 'hidden' })
  await field.fill(content('Interactive edit'))
  await writeFile(file, content('External revision'))
  assert.equal((await write()).payload, 7)
  await active.locator('.editor-cover output').filter({ hasText: '磁盘有新版' }).waitFor()
  await field.fill(content('Latest interactive edit'))
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), copy.click()])
  assert.equal(nameOf(await readFile(await download.path(), 'utf8')), 'Latest interactive edit')
  assert.equal(await disk(), 'External revision')
})

test('a 100-page board can be edited, saved and reopened through the native bridge', async t => {
  const board = { version: '2.25', children: Array.from({ length: 100 }, (_, p) => ({
    id: `page-${p}`, type: 'frame', name: `Page ${p}`, width: 800, height: 600,
    children: Array.from({ length: 100 }, (_, n) => ({
      id: `p${p}-r${n}`, type: 'rectangle', name: `Rectangle ${n}`, x: n % 10 * 40, y: Math.floor(n / 10) * 30,
      width: 32, height: 22, fill: '#4285f4', opacity: 1,
    })),
  })) }
  const document = JSON.stringify(board)
  assert.ok(Buffer.byteLength(document) > 1_000_000)
  const { field, write, tab, close, open, ready, file } = await openPanel(t, 'Large', { document })
  await ready()
  assert.deepEqual(JSON.parse(await field.inputValue()), board)
  board.children[0].name = 'Edited first page'
  await field.fill(JSON.stringify(board))
  assert.equal((await write()).payload, 0)
  await close.click(); await tab.waitFor({ state: 'detached' })
  const saved = JSON.parse(await readFile(file, 'utf8'))
  const { fileToken, ...savedBoard } = saved
  assert.match(fileToken, /^[\da-f-]{36}$/)
  assert.deepEqual(savedBoard, board)
  await open(); await ready()
  assert.deepEqual(JSON.parse(await field.inputValue()), saved)
})
