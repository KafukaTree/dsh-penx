// Run from dsh-plugin with --tarball /path/to/dsh-penx.tgz or --launcher /path/to/installed/scripts/penx-launcher.mjs.
// Both paths install in a disposable DSH profile. An existing isolated DSH test can call verifyNativeWorkspace directly.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { PNG } from 'pngjs'

const run = promisify(execFile)
const viewport = { width: 1440, height: 900 }
const officialEditor = 'https://app.pen.dev/new?embed'
const fileName = 'Color study.pen'
const frameName = 'Review sheet'
const shapeId = 'swatch'
const oldName = 'Teal swatch'
const savedName = 'Moved swatch'
const oldColor = '#164E63'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function until(check, description, timeout = 15_000) {
  const deadline = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

function fixture() {
  return { version: '2.25', fileToken: '782dbe22-6f61-42a6-93df-8fa718fc0c24', children: [{
    type: 'frame', id: 'sheet', name: frameName, layout: 'none', x: 0, y: 0,
    width: 640, height: 350, fill: '#FFFFFF', clip: true, children: [
      { type: 'rectangle', id: shapeId, name: oldName, x: 56, y: 52, width: 216, height: 122, fill: oldColor },
      { type: 'text', id: 'caption', name: 'Caption', x: 56, y: 205, content: 'Color study', fontFamily: 'Inter', fontSize: 40, fill: '#182733' },
    ],
  }] }
}

function nodeById(root, id) {
  if (root.id === id) return root
  for (const child of root.children ?? []) {
    const found = nodeById(child, id)
    if (found) return found
  }
}

const privateEnv = root => ({
  PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: root, TMPDIR: root,
  XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'),
})

async function temporaryDrafts(workspaceStateDir) {
  const roots = await Promise.all([realpath('/tmp'), realpath(tmpdir())])
  const parent = await realpath(dirname(resolve(workspaceStateDir)))
  const check = path => assert.ok(roots.some(root => path === root || path.startsWith(root + sep)), 'Supply the state directory of an isolated test instance in the OS temporary directory')
  check(parent)
  await mkdir(workspaceStateDir, { recursive: true, mode: 0o700 })
  const state = await realpath(workspaceStateDir)
  check(state)
  const drafts = join(state, 'Drafts')
  await mkdir(drafts, { recursive: true, mode: 0o700 })
  assert.equal(await realpath(drafts), drafts)
  return drafts
}

async function reviewHome(home, page, file, evidenceDir) {
  const board = home.getByText(fileName, { exact: true })
  await home.locator('#workspace-home').waitFor()
  for (const id of ['open-local', 'home-add', 'home-web-import', 'home-select-style', 'home-recent', 'home-drafts', 'home-systems', 'home-search', 'home-sort']) {
    assert.ok(await home.locator(`#${id}`).isVisible(), `Workspace control ${id}`)
  }
  await home.locator('#home-drafts').click()
  await board.waitFor()
  assert.equal(await home.locator('#home-drafts').getAttribute('aria-pressed'), 'true')
  const search = home.locator('#home-search')
  await search.fill('No such sample 97021')
  await home.locator('#home-list').getByText('没有匹配的画板。', { exact: true }).waitFor()
  await search.fill('Color study')
  await board.waitFor()
  await search.fill('')
  await home.locator('#home-sort').selectOption('name')
  for (const view of ['grid', 'list']) {
    await home.locator(`[data-home-view="${view}"]`).click()
    assert.equal(await home.locator('#home-list').getAttribute('data-view'), view)
  }
  const copyName = 'Color study copy.pen'
  const renamed = 'Color study variation.pen'
  const manage = async name => {
    const row = home.locator('.home-row').filter({ has: home.getByText(name, { exact: true }) })
    assert.equal(await row.getAttribute('data-file'), join(dirname(file), name))
    const button = home.getByRole('button', { name: `管理 ${name}`, exact: true })
    await button.focus()
    await button.click()
    await home.locator('#home-menu:popover-open').waitFor()
  }
  await manage(fileName)
  const actions = await home.locator('#home-menu button:visible').allTextContents()
  for (const action of ['打开', '在访达中显示', '重命名', '制作副本', '移到废纸篓…']) assert.ok(actions.includes(action))
  await home.getByRole('button', { name: '制作副本', exact: true }).click()
  await home.getByText(copyName, { exact: true }).waitFor()
  await manage(copyName)
  await home.getByRole('button', { name: '重命名', exact: true }).click()
  await home.locator('#home-rename-input').fill(renamed)
  await home.getByRole('button', { name: '保存名称', exact: true }).click()
  await home.getByText(renamed, { exact: true }).waitFor()
  await assert.rejects(stat(join(dirname(file), copyName)), { code: 'ENOENT' })
  const duplicate = JSON.parse(await readFile(join(dirname(file), renamed), 'utf8'))
  assert.deepEqual(duplicate.children, fixture().children)
  await page.screenshot({ path: join(evidenceDir, 'home.png') })

  await home.locator('#home-web-import').click()
  const dialog = home.locator('#web-import-dialog')
  await dialog.waitFor()
  const input = dialog.locator('#web-import-url')
  const status = dialog.locator('#web-import-status')
  await input.fill('invalid-local-address')
  const submit = dialog.locator('[type="submit"]')
  await until(() => submit.isEnabled(), 'import availability or retry')
  const unavailable = !/^(?:导入|开始导入)$/u.test((await submit.textContent()).trim())
  if (!unavailable) {
    await submit.click()
    assert.equal(await input.getAttribute('aria-invalid'), 'true')
  }
  const importMessage = (await status.innerText()).trim()
  assert.ok(importMessage.length > 4, 'Import reports a cause next to its input')
  await page.screenshot({ path: join(evidenceDir, 'import.png') })
  await dialog.getByRole('button', { name: '返回', exact: true }).click()
  return { search: true, views: ['grid', 'list'], actions, duplicatedAndRenamed: renamed, importMessage, importAvailable: !unavailable }
}

async function openNative(home, file, label) {
  const board = home.locator('.home-row').filter({ has: home.getByText(fileName, { exact: true }) })
  assert.equal(await board.getAttribute('data-file'), file)
  await board.click()
  const editor = home.locator('.editor-view:not([inert]) iframe[data-penx-document-ready="true"]:not([data-staged])')
  const retry = home.locator('.editor-view:not([inert]) .retry-load:visible')
  await editor.or(retry).first().waitFor({ timeout: 60_000 })
  if (await retry.isVisible() && !await editor.isVisible()) await retry.click()
  await editor.waitFor({ timeout: 60_000 })
  const frame = await (await editor.elementHandle()).contentFrame()
  assert.equal(frame.url(), officialEditor)
  await frame.locator('canvas').first().waitFor()
  const toolbar = frame.getByRole('toolbar')
  const tools = ['Move', 'Rectangle', 'Primitives', 'Pen', 'Text', 'Frame', 'Hand', 'Variables']
  for (const name of tools) assert.ok(await toolbar.getByRole('button', { name, exact: true }).isVisible(), `Native tool ${name}`)
  const decline = frame.getByRole('button', { name: 'Decline', exact: true })
  await decline.waitFor({ timeout: 3000 }).catch(() => {})
  if (await decline.isVisible()) await decline.click()

  const rootLayer = frame.getByRole('treeitem', { name: frameName, exact: true })
  const inView = await rootLayer.evaluateAll(nodes => nodes.some(node => {
    const { left, top, width, height } = node.getBoundingClientRect()
    return node.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  }))
  if (!inView) await toolbar.getByRole('button', { name: 'Sidebar', exact: true }).click()
  if (await rootLayer.getAttribute('aria-expanded') === 'false') await rootLayer.getByRole('button').first().click()
  const layer = frame.getByRole('treeitem', { name: label, exact: true })
  await layer.click()
  await frame.getByRole('button', { name: 'Align left', exact: true }).waitFor()
  assert.ok(await frame.getByRole('button', { name: 'W', exact: true }).isVisible())
  assert.ok(await frame.getByRole('button', { name: 'H', exact: true }).isVisible())
  return { editor, frame, layer, tools }
}

async function selectedStatus(context, homeUrl, file) {
  return until(async () => {
    const response = await context.request.get(new URL('/v1/canvases', homeUrl).href, { timeout: 4000 })
    assert.equal(response.status(), 200)
    const { canvases } = await response.json()
    return canvases.find(item => item.file === file && item.mode === 'live' && item.ready && item.selection.some(node => node.id === shapeId && node.type === 'rectangle'))
  }, 'the exact layer selection reported by the bridge')
}

async function renameNativeLayer(page, frame, from, to) {
  const layer = frame.getByRole('treeitem', { name: from, exact: true })
  await layer.dblclick()
  await layer.getByRole('textbox').fill(to)
  await page.keyboard.press('Enter')
  await frame.getByRole('treeitem', { name: to, exact: true }).waitFor()
}

// Read the visible swatch from Chrome's rendered pixels. Its center moves with the DSH navigation and native panels.
async function dragSwatch(page) {
  const { data, width, height } = PNG.sync.read(await page.screenshot())
  const spans = []
  for (let y = 0; y < height; y++) {
    let start = 0
    for (let x = 0; x <= width; x++) {
      const i = (y * width + x) * 4
      if (x < width && data[i] === 0x16 && data[i + 1] === 0x4e && data[i + 2] === 0x63) continue
      if (x - start > 50) spans.push({ x: (x + start) / 2, y })
      start = x + 1
    }
  }
  assert.ok(spans.length >= 20, 'A large teal swatch rendered on the native canvas')
  const { x, y } = spans[Math.floor(spans.length / 2)]
  await page.mouse.move(x, y)
  await page.mouse.down()
  try { await page.mouse.move(x + 50, y, { steps: 12 }) } finally { await page.mouse.up() }
}

async function saveFailure({ page, home, native, closeTab, file, baseline, evidenceDir }) {
  const changed = 'Unconfirmed change'
  const latest = 'Edited after save failure'
  const before = await readFile(file)
  let rejected = 0
  const offline = async route => {
    if (route.request().postDataJSON()?.action !== 'save') return route.continue()
    rejected++
    return route.abort('connectionfailed')
  }
  const route = '**/v1/canvas/*/bridge'
  const status = home.locator('.editor-view:not([inert]) .editor-cover output')
  const copy = home.getByRole('button', { name: '下载修改副本', exact: true })
  await page.route(route, offline)
  const recovery = {}
  try {
    await renameNativeLayer(page, native, savedName, changed)
    await closeTab.click()
    await until(() => rejected > 0, 'the native write to reach the disconnected local save endpoint')
    await status.waitFor({ timeout: 4500 }).catch(() => {})
    recovery.message = await status.isVisible() ? await status.innerText() : ''
    recovery.copyVisible = await copy.isVisible()
    recovery.tabKept = await closeTab.isVisible()
    assert.deepEqual(await readFile(file), before, 'A refused save must preserve the existing disk bytes')
    await page.screenshot({ path: join(evidenceDir, 'save-error.png') })
    if (!baseline) {
      assert.ok(recovery.tabKept)
      assert.match(recovery.message, /保存未获确认/u)
      assert.ok(recovery.copyVisible)
    }
    if (recovery.copyVisible) {
      await renameNativeLayer(page, native, changed, latest)
      const [download] = await Promise.all([page.waitForEvent('download'), copy.click()])
      assert.equal(download.suggestedFilename(), 'Color study-未保存副本.pen')
      const downloaded = await readFile(await download.path())
      recovery.downloadedName = nodeById(JSON.parse(downloaded), shapeId).name
      assert.equal(recovery.downloadedName, latest)
      await writeFile(join(evidenceDir, 'recovered.pen'), downloaded)
      assert.deepEqual(await readFile(file), before, 'Downloading a copy must preserve the current disk revision')
    }
  } finally {
    await page.unroute(route, offline)
  }
  if (recovery.tabKept) {
    await closeTab.click()
    await home.locator('#workspace-home').waitFor()
    recovery.nameAfterReconnect = nodeById(JSON.parse(await readFile(file)), shapeId).name
    if (!baseline) assert.equal(recovery.nameAfterReconnect, latest)
  }
  return recovery
}

/** homeUrl and dshUrl belong to the same isolated DSH. Its state directory is disposable and the UI records recent files there. */
export async function verifyNativeWorkspace({ homeUrl, dshUrl, dshCookie, workspaceStateDir, packageInfo }) {
  const bridge = new URL(homeUrl)
  const dsh = new URL(dshUrl)
  for (const target of [bridge, dsh]) {
    assert.equal(target.protocol, 'http:')
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Expected an isolated loopback host')
  }
  assert.equal(bridge.pathname, '/v1/home')
  const evidenceDir = await realpath(await mkdtemp(join(tmpdir(), 'penx-native-evidence-')))
  const drafts = await temporaryDrafts(workspaceStateDir)
  const file = join(drafts, fileName)
  const original = JSON.stringify(fixture(), null, 2)
  await writeFile(file, original, { flag: 'wx', mode: 0o600 })
  const browserHome = await realpath(await mkdtemp(join(tmpdir(), 'penx-native-browser-')))
  console.log(`Native workspace evidence ${evidenceDir}`)
  let browser, page
  const report = { evidenceDir, packageInfo, viewport, host: 'DSH Web', editor: officialEditor, originalSha256: digest(original) }
  try {
    browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.PENX_CHROME || undefined, env: privateEnv(browserHome) })
    const context = await browser.newContext({ viewport, locale: 'en-US', deviceScaleFactor: 1, colorScheme: 'light', serviceWorkers: 'block' })
    if (dshCookie) {
      const separator = dshCookie.indexOf('=')
      assert.ok(separator > 0)
      await context.addCookies([{ name: dshCookie.slice(0, separator), value: dshCookie.slice(separator + 1), url: dsh.origin, httpOnly: true }])
    }
    page = await context.newPage()
    page.setDefaultTimeout(12_000)
    const responses = []
    page.on('response', response => { if (response.url() === officialEditor && response.request().isNavigationRequest()) responses.push(response.status()) })
    const notice = page.getByRole('dialog').filter({ hasText: /Preview Notice|预览须知|预览提示/ })
    await page.addLocatorHandler(notice, () => notice.getByRole('button', { name: /Continue|继续/ }).click())
    const welcome = page.getByRole('dialog').filter({ hasText: /Get started|登录以开始/ })
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: /Close|关闭/ }).click())
    await page.goto(dshCookie ? dsh.origin : dsh.href, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    assert.ok(await page.evaluate(() => !!window.__DSH_BOOT__), 'Open the actual DSH shell')
    const nav = page.getByRole('button', { name: 'PenX', exact: true })
    await nav.waitFor()
    await nav.click()
    const host = page.locator('section[aria-label="PenX"]:visible iframe[src*="/v1/home?"]')
    await host.waitFor()
    const home = await (await host.elementHandle()).contentFrame()
    await home.locator('#workspace-home').waitFor()
    assert.equal(new URL(home.url()).origin, bridge.origin, 'DSH panel must use the supplied bridge')
    assert.equal(await nav.getAttribute('aria-current'), 'page')
    report.home = await reviewHome(home, page, file, evidenceDir)

    const first = await openNative(home, file, oldName)
    const initial = await selectedStatus(context, bridge, file)
    assert.equal(initial.revision, digest(original))
    await renameNativeLayer(page, first.frame, oldName, savedName)
    await dragSwatch(page)

    const closeTab = home.getByRole('button', { name: `关闭 ${fileName}`, exact: true })
    await closeTab.click()
    await home.locator('#workspace-home').waitFor()
    await first.editor.waitFor({ state: 'detached' })
    const saved = await readFile(file)
    await writeFile(join(evidenceDir, 'saved.pen'), saved)
    const document = JSON.parse(saved)
    const swatch = nodeById(document, shapeId)
    assert.ok(swatch, 'Persisted document contains the original rectangle ID')
    assert.equal(swatch.name, savedName)
    const xBefore = nodeById(fixture(), shapeId).x
    assert.ok(swatch.x > xBefore, 'The user drag moved the rectangle right in the saved file')
    assert.equal(nodeById(document, 'caption').content, 'Color study')

    await home.locator('#home-recent').click()
    const reopened = await openNative(home, file, savedName)
    assert.notEqual(reopened.frame, first.frame)
    await reopened.frame.locator(`input[value="${swatch.x}"]`).waitFor()
    await reopened.frame.locator(`input[value="${oldColor.slice(1)}" i]`).waitFor()
    const current = await selectedStatus(context, bridge, file)
    assert.equal(current.revision, digest(saved))
    assert.equal(current.selection.find(node => node.id === shapeId).name, savedName)
    assert.ok(responses.includes(200), 'Google Chrome received the official editor document over HTTPS')
    await page.screenshot({ path: join(evidenceDir, 'editor.png') })
    report.native = { chrome: browser.version(), tools: reopened.tools, responses, selection: current.selection,
      savedSha256: current.revision, savedName, xBefore, xAfter: swatch.x, reopened: true }
    report.saveFailure = await saveFailure({ page, home, native: reopened.frame, closeTab, file, evidenceDir, baseline: packageInfo?.version === '0.4.11' })
    await writeFile(join(evidenceDir, 'result.json'), JSON.stringify(report, null, 2))
    console.log(`Native file management, editing, save and reopen passed. ${join(evidenceDir, 'result.json')}`)
    return report
  } catch (error) {
    if (page) {
      await page.screenshot({ path: join(evidenceDir, 'failure.png'), timeout: 4000 }).catch(() => {})
      const accessibility = await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '')
      await writeFile(join(evidenceDir, 'failure.txt'), accessibility)
    }
    throw new Error(`Native workspace acceptance failed. Evidence in ${evidenceDir}`, { cause: error })
  } finally {
    try { await browser?.close() } finally { await rm(browserHome, { recursive: true, force: true }) }
  }
}

async function main() {
  const { values } = parseArgs({ options: { launcher: { type: 'string' }, tarball: { type: 'string' } } })
  if (Boolean(values.launcher) === Boolean(values.tarball)) throw Error('Use --tarball /path/to/dsh-penx.tgz or --launcher /path/to/installed/scripts/penx-launcher.mjs')
  // Keep Unix relay socket paths short on macOS.
  const scratch = await realpath(await mkdtemp('/tmp/px-native-'))
  const env = { ...privateEnv(scratch), DSH_HOME: join(scratch, 'dsh'), DSH_AGENTS_HOME: join(scratch, 'agents'),
    DSH_TELEMETRY_DISABLED: '1', PENX_WORKSPACE_STATE_DIR: join(scratch, 'state'), PENX_LIVE_RUNTIME_DIR: join(scratch, 'relay'),
    npm_config_cache: join(scratch, 'npm-cache'), npm_config_update_notifier: 'false' }
  const cwd = join(scratch, 'work')
  await mkdir(cwd)
  const execute = (command, args) => run(command, args, { env, cwd, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 })
  const dsh = process.env.PENX_DSH_EXECUTABLE || 'dsh'
  let child, stopped
  try {
    let archive = values.tarball && await realpath(resolve(values.tarball))
    if (!archive) {
      const installedLauncher = await realpath(resolve(values.launcher))
      assert.equal(basename(installedLauncher), 'penx-launcher.mjs')
      const installed = dirname(dirname(installedLauncher))
      const { stdout } = await execute('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', scratch, installed])
      archive = join(scratch, JSON.parse(stdout)[0].filename)
    }
    const profile = 'penx-native-test'
    await execute(dsh, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
    await execute(dsh, ['plugin', '--profile', profile, 'add', archive])
    const installed = join(env.DSH_HOME, 'profiles', profile, 'node_modules', 'dsh-penx')
    const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'dsh-penx')
    const packageInfo = { version: manifest.version, archiveSha256: digest(await readFile(archive)) }
    if (values.launcher) assert.deepEqual(await readFile(join(installed, 'scripts/penx-launcher.mjs')), await readFile(resolve(values.launcher)))
    const patch = join(scratch, 'test-config.json')
    await writeFile(patch, JSON.stringify([{ id: 'workspace-controller', config: { documentsDirectory: join(scratch, 'documents') } },
      { id: 'session-telemetry-otel', disabled: true }, { id: 'product-analytics', disabled: true }]))
    child = spawn(dsh, ['--profile', profile, '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    stopped = once(child, 'close')
    stopped.catch(() => {})
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part })
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part })
    const dshUrl = await Promise.race([until(() => /dsh web: (http:\/\/127\.0\.0\.1:\d+\/[^\s]+)/u.exec(stdout)?.[1], 'isolated DSH Web', 35_000),
      stopped.then(() => { throw Error(`Isolated DSH stopped during startup. ${stderr}`) })])
    const signIn = await fetch(dshUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    assert.equal(signIn.status, 303)
    const cookie = signIn.headers.getSetCookie()[0].split(';')[0]
    const response = await fetch(new URL('/dsh-penx/home', dshUrl), { method: 'POST',
      headers: { cookie, 'x-dsh-penx': '1', 'x-dsh-penx-sidebar': '1' }, signal: AbortSignal.timeout(15_000) })
    assert.equal(response.status, 200)
    const { url: homeUrl } = await response.json()
    await verifyNativeWorkspace({ homeUrl, dshUrl, dshCookie: cookie, workspaceStateDir: env.PENX_WORKSPACE_STATE_DIR, packageInfo })
  } finally {
    if (child && stopped && child.exitCode === null) {
      child.kill('SIGTERM')
      const timeout = setTimeout(() => child.kill('SIGKILL'), 4000)
      try { await stopped } finally { clearTimeout(timeout) }
    }
    await rm(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
