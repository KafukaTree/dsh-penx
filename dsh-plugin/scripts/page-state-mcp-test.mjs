import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright-core'

// Exercise a real MCP server and the renderer API against an app whose dialog and
// draft exist only in the current tab. All account and form data are fixtures.
const launcher = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('penx-launcher.mjs', import.meta.url))
const evidence = process.argv[3] && resolve(process.argv[3])
const scratch = await mkdtemp(join(await realpath(tmpdir()), 'penx-state-check-'))
const server = createServer((req, res) => {
  const route = new URL(req.url, 'http://localhost').pathname
  if (route === '/enter') {
    res.writeHead(303, { Location: '/workspace', 'Set-Cookie': 'test-session=demo; Path=/; HttpOnly; SameSite=Lax' }).end()
    return
  }
  if (route === '/workspace' && !req.headers.cookie?.includes('test-session=demo')) {
    res.writeHead(302, { Location: '/login' }).end()
    return
  }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  if (route === '/login') {
    res.end('<title>Sign in</title><main><h1>Sign in</h1><input type="password"><button>Continue</button></main>')
    return
  }
  if (route === '/challenge') {
    res.end('<title>Just a moment...</title><main><h1>Verify you are human</h1></main>')
    return
  }
  if (route === '/public') {
    res.end('<title>Release notes</title><main><h1>Release notes</h1><p>Public preview build</p></main>')
    return
  }
  res.end(`<!doctype html><title>Build settings</title><style>
    body { margin: 48px; font: 18px Arial; color: #182b3e; background: #f4f7fa }
    dialog { width: 340px; padding: 24px; border: 1px solid #8093a7; border-radius: 8px }
    label, input { display: block; margin: 12px 0 } input { padding: 8px }
    </style><main><h1>Development workspace</h1><button onclick="settings.showModal()">Edit build</button></main>
    <dialog id="settings"><h2>Build settings</h2><label>Release name<input id="release"></label>
    <label>Signing password<input id="secret" type="password"></label><button>Save changes</button></dialog>`)
})
const client = new Client({ name: 'penx-state-integration', version: '1.0' })
let browser
let source
try {
  await new Promise((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready) })
  const origin = `http://127.0.0.1:${server.address().port}`
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [launcher, 'mcp'], env: {
    ...process.env, PENX_WORKSPACE_STATE_DIR: join(scratch, 'workspace'),
  }, stderr: 'inherit' }))
  async function tool(name, args) {
    return client.callTool({ name, arguments: args }, undefined, { timeout: 240_000 })
  }
  async function call(name, args) {
    const reply = await tool(name, args)
    assert.ok(!reply.isError, JSON.stringify(reply.content))
    return reply.structuredContent
  }
  const kit = await call('prepare_page_capture', { directory: join(scratch, 'kit') })
  const manifest = JSON.parse(await readFile(join(kit.extensionDirectory, 'manifest.json'), 'utf8'))
  assert.ok(manifest.permissions.includes('activeTab'))
  assert.deepEqual(manifest.host_permissions ?? [], [])
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 880, height: 620 } })
  await page.goto(`${origin}/enter`)
  await page.addScriptTag({ path: kit.rendererScript })
  async function capture(label) {
    const state = await page.evaluate(() => globalThis.penxPageCapture.capture())
    const serialized = JSON.stringify(state)
    assert.ok(!serialized.includes('fixture-secret-value'))
    const path = join(scratch, `${label}.penx-capture.json`)
    await writeFile(path, serialized, { mode: 0o600 })
    return path
  }
  const initial = await capture('workspace')
  await page.getByRole('button', { name: 'Edit build' }).click()
  await page.locator('#release').fill('Preview channel B')
  await page.locator('#secret').fill('fixture-secret-value')
  const dialog = await capture('dialog')
  assert.ok(await page.locator('dialog').evaluate(el => el.open))
  assert.equal(await page.locator('#release').inputValue(), 'Preview channel B')
  const draft = await call('import_page_state', { capture_file: dialog, expected_text: 'Preview channel B' })
  assert.ok(['verified', 'partial'].includes(draft.status), JSON.stringify(draft))
  assert.equal(draft.verification.expectedTextMatched, true)
  const board = await readFile(draft.out, 'utf8')
  assert.ok(board.includes('Build settings') && board.includes('Preview channel B'))
  assert.ok(!board.includes('fixture-secret-value'))
  assert.equal((await call('inspect_design', { file_path: draft.out })).revision, draft.revision)
  assert.ok((await call('list_boards', {})).boards.some(entry => entry.file === draft.out))
  assert.ok((await tool('import_page_state', { capture_file: initial, file_path: draft.out })).isError)
  assert.equal(await readFile(draft.out, 'utf8'), board)
  console.log('Current signed-in dialog: %s, expected draft text matched, existing file preserved. %s', draft.status, draft.warnings.join(' '))
  const sourceFile = join(scratch, 'build.penx-source.json')
  const { startPageSource } = await import(pathToFileURL(kit.devSourceModule).href)
  source = await startPageSource({
    sourceFile,
    capture: () => page.evaluate(() => globalThis.penxPageCapture.capture()),
    states: {
      previewA: () => page.locator('#release').fill('Preview channel A'),
      previewB: () => page.locator('#release').fill('Preview channel B'),
    },
  })
  const catalog = await call('list_page_states', { source_file: sourceFile })
  assert.deepEqual([...catalog.states].sort(), ['previewA', 'previewB'])
  for (const [state, expected] of [['previewA', 'Preview channel A'], ['previewB', 'Preview channel B']]) {
    const result = await call('import_page_state', { source_file: sourceFile, state, expected_text: expected })
    assert.equal(result.verification.expectedTextMatched, true)
    assert.ok(['verified', 'partial'].includes(result.status), JSON.stringify(result))
    assert.equal(await page.locator('#release').inputValue(), expected)
    console.log('App-declared state %s: %s', state, result.status)
  }
  if (evidence) {
    // Keep the synthetic reference view beside the converted board for visual review.
    await mkdir(evidence, { recursive: false })
    await page.screenshot({ path: join(evidence, 'browser.png') })
    const example = await call('import_page_state', { source_file: sourceFile, expected_text: 'Preview channel B', file_path: join(evidence, 'Build settings.pen') })
    assert.equal(example.verification.expectedTextMatched, true)
    await call('screenshot_frame', { file_path: example.out, frame_id: example.rootId, expected_revision: example.revision, output_path: join(evidence, 'board.png') })
    await writeFile(join(evidence, 'verification.json'), JSON.stringify(example, null, 2))
  }
  async function checkBlocked(input, name) {
    const out = join(scratch, `${name}.pen`)
    const result = await call('import_page_state', { ...input, file_path: out })
    assert.equal(result.status, 'blocked', JSON.stringify(result))
    await assert.rejects(access(out), { code: 'ENOENT' })
  }
  await checkBlocked({ capture_file: initial, expected_text: 'Preview channel B' }, 'wrong-state')
  await checkBlocked({ url: `${origin}/workspace`, expected_text: 'Development workspace' }, 'login-redirect')
  await checkBlocked({ url: `${origin}/challenge` }, 'http-200-challenge')
  const publicResult = await call('import_page_state', { url: `${origin}/public`, expected_text: 'Public preview build' })
  assert.equal(publicResult.verification.editableTextMatched, true)
  assert.equal(publicResult.verification.expectedTextMatched, null)
  assert.equal(publicResult.status, 'partial', JSON.stringify(publicResult))
  const scopedArgs = { url: `${origin}/public`, selector: 'p', expected_text: 'Public preview build', viewport: '640x480', wait: 0 }
  const scoped = await call('import_page_state', scopedArgs)
  assert.equal(scoped.status, 'verified', JSON.stringify(scoped))
  assert.equal(scoped.verification.captureScope, 'region')
  assert.equal(scoped.verification.region.selector, 'p')
  assert.equal(scoped.verification.expectedTextMatched, true)
  const imported = JSON.parse(await readFile(scoped.out, 'utf8'))
  const visit = layer => [layer, ...(layer.children ?? []).flatMap(visit)]
  assert.deepEqual(imported.children.flatMap(visit).filter(layer => layer.type === 'text').map(layer => layer.content), ['Public preview build'])
  assert.ok((await tool('import_page_state', { capture_file: initial, selector: 'main' })).isError)
  const { stdout } = await promisify(execFile)(process.execPath, [launcher, 'import-page-state', '--url', scopedArgs.url, '--selector', scopedArgs.selector,
    '--expected-text', scopedArgs.expected_text, '--viewport', scopedArgs.viewport, '--wait', '0', '--out', join(scratch, 'selector-cli.pen')])
  assert.deepEqual(JSON.parse(stdout).verification.region, scoped.verification.region)
  const unknown = await call('import_page_state', { capture_file: initial })
  assert.equal(unknown.status, 'needs_confirmation', JSON.stringify(unknown))
  console.log('Fresh public page: %s. Unconfirmed state: %s. Wrong state, login redirect and HTTP 200 challenge blocked.', publicResult.status, unknown.status)
} finally {
  await source?.close()
  await browser?.close()
  await client.close()
  server.closeAllConnections()
  if (server.listening) await new Promise(done => server.close(done))
  await rm(scratch, { recursive: true, force: true })
}
