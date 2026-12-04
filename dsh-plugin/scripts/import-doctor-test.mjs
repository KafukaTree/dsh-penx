import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { findBrowser, pencilAppCandidates } from './runtime-paths.mjs'

const execute = promisify(execFile)
const plugin = fileURLToPath(new URL('..', import.meta.url))
const existing = (...files) => async path => files.includes(path)
const exists = path => access(path).then(() => true, () => false)

test('Windows browser paths cover unexported standard roots, registry registrations and quoted variable expansion', async () => {
  const settings = { platform: 'win32', home: 'C:\\Users\\PenX', env: { SystemRoot: 'D:\\Windows' } }
  const edge = 'D:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  const chrome = 'C:\\Users\\PenX\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'
  assert.equal(await findBrowser({ ...settings, probe: existing(edge) }), edge)
  assert.equal(await findBrowser({ ...settings, probe: existing(chrome) }), chrome)
  const registered = 'F:\\Company Software\\Edge\\msedge.exe'
  assert.equal(await findBrowser({ ...settings, env: { ...settings.env, Managed: 'F:\\Company Software' }, probe: existing(registered),
    registeredPaths: async () => ['msedge.exe', '%MANAGED%\\Edge\\msedge.cmd', '"%MANAGED%\\Edge\\msedge.exe"'] }), registered)
  const custom = 'F:\\Company Software\\Chrome\\chrome.exe'
  assert.equal(await findBrowser({ ...settings, env: { Managed: 'F:\\Company Software', PENX_CHROME_PATH: '"%MANAGED%\\Chrome\\chrome"' },
    probe: existing(custom), registeredPaths: async () => { throw new Error('override should win') } }), custom)
  assert.equal(await findBrowser({ ...settings, probe: existing(), registeredPaths: async () => [] }), undefined)
})

test('Windows Pencil executable and app.asar are independent candidates', () => {
  const { apps, configured } = pencilAppCandidates({ platform: 'win32', home: 'C:\\Users\\PenX',
    env: { LocalAppData: 'D:\\User Data', PENX_IMPORT_APP_PATH: '"%LOCALAPPDATA%\\App Cache\\app.asar"' } })
  assert.ok(apps.some(({ installed, resource }) => installed === 'D:\\User Data\\Programs\\Pencil\\Pencil.exe'
    && resource === 'D:\\User Data\\Programs\\Pencil\\resources\\app.asar'))
  assert.equal(configured, 'D:\\User Data\\App Cache\\app.asar')
})

test('installed-shape doctor, clean portable URL import and browser-independent local capture', { timeout: 240_000 }, async t => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'penx import doctor '))
  // Darwin limits local socket paths to 103 bytes, shorter than some TMPDIR values.
  const relay = process.platform === 'win32' ? join(scratch, 'relay') : await mkdtemp('/tmp/penx-test-')
  const runtime = join(scratch, 'runtime'), scripts = join(scratch, 'scripts'), lib = join(scratch, 'lib')
  const launcher = join(scripts, 'penx-launcher.mjs')
  const invalidBrowser = join(scratch, 'no-browser.exe')
  const resources = join(scratch, 'dummy-pencil', 'app.asar')
  const engine = join(scratch, 'dummy-converter')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PENX_/iu.test(key)))
  Object.assign(env, { PENX_CHROME_PATH: invalidBrowser, PENX_IMPORT_APP_PATH: resources, PENX_IMPORT_ENGINE_DIR: engine,
    PENX_IMPORT_CACHE_DIR: join(scratch, 'empty-cache'), PENX_WORKSPACE_STATE_DIR: join(scratch, 'state'), PENX_LIVE_RUNTIME_DIR: relay })
  const cli = (args, extraEnv) => execute(process.execPath, [launcher, ...args], { cwd: scratch, env: { ...env, ...extraEnv }, timeout: 120_000 })
  const json = async (args, extraEnv) => JSON.parse((await cli(args, extraEnv)).stdout)
  const failed = (args, extraEnv) => cli(args, extraEnv).then(() => { throw new Error('expected exit 1') }, error => {
    assert.equal(error.code, 1, error.message)
    return JSON.parse(error.stdout || error.stderr.split('\n').find(line => line.startsWith('{')))
  })
  const server = createServer((req, res) => {
    if (req.headers.cookie) return res.writeHead(403).end()
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<!doctype html><title>Release</title><main><h1>Portable release smoke</h1><p>Editable text</p><button>Review</button></main>')
  })
  let bridge
  let stage = 'assemble installed layout'
  const mcp = new Client({ name: 'penx-import-doctor-test', version: '0.1' })
  try {
    await Promise.all([mkdir(scripts), mkdir(runtime), mkdir(dirname(resources), { recursive: true }),
      symlink(join(plugin, 'node_modules'), join(scratch, 'node_modules'), 'junction'),
      copyFile(join(plugin, 'package.json'), join(scratch, 'package.json'))])
    // No need to build in or modify the working project's lib/ folder.
    await execute(process.execPath, [join(plugin, 'build.mjs'), lib])
    await Promise.all([copyFile(join(plugin, 'scripts', 'runtime-paths.mjs'), join(scripts, 'runtime-paths.mjs')),
      copyFile(join(plugin, 'scripts', 'penx-launcher.mjs'), launcher), writeFile(resources, 'dummy app resources'),
      writeFile(join(runtime, 'manifest.json'), '{}')])
    // The doctor should still run if the runtime panel itself is missing.
    stage = 'diagnose incomplete and browserless layouts'
    const broken = await failed(['doctor', '--json'])
    assert.equal(broken.portableImporter.status, 'incomplete')
    assert.ok(broken.portableImporter.missing.includes('pen-import/current-page.js'))
    assert.equal(broken.browser.status, 'invalid_override')
    assert.equal(broken.browser.override, 'PENX_CHROME_PATH')
    assert.equal(broken.optionalPencil.appResources.status, 'found')
    assert.equal(broken.optionalPencil.converter.status, 'not_detected')
    assert.equal(broken.capabilities.captureFile, true)
    const runtimeFiles = ['penx_live.html', 'penx_open_dialog.js', 'pen-import/capture.mjs', 'pen-import/current-page.js', 'pen-import/dev-source.mjs', 'clip/frame_snapshot.mjs']
    await Promise.all(runtimeFiles.map(async file => {
      await mkdir(dirname(join(runtime, file)), { recursive: true })
      await copyFile(join(plugin, '..', file), join(runtime, file))
    }))
    const unavailable = await failed(['doctor', '--json'])
    assert.equal(unavailable.portableImporter.status, 'ready')
    assert.equal(unavailable.capabilities.anonymousUrl, false)
    assert.equal(unavailable.capabilities.visualVerification, false)
    assert.match((await failed(['import', 'http://127.0.0.1/'])).error, /PENX_CHROME_PATH/u)
    const captureFile = join(scratch, 'current-page.penx-capture.json')
    const url = 'https://fixture.invalid/current', text = 'Portable captured text'
    await writeFile(captureFile, JSON.stringify({ format: 'penx-page-capture', version: 1, title: 'Current page', url, warnings: [],
      payload: { version: 1, fonts: [], images: [{ url: 'https://penx-assets.invalid/test.png', contentType: 'image/png',
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' }],
      snapshot: { url, scope: 'viewport', textVisibility: 'hit-test-v1', dpr: 1, viewport: { w: 300, h: 160 },
        root: { tag: 'body', rect: { x: 0, y: 0, w: 300, h: 160 }, style: { backgroundColor: '#ffffff' }, children: [
          { tag: '#text', rect: { x: 0, y: 10, w: 180, h: 24 }, text, foreground: true, isTextLeaf: true,
            style: { color: '#000000', fontSize: '18px', fontFamily: 'Arial' }, children: [] },
          { tag: 'img', rect: { x: 8, y: 90, w: 40, h: 40 }, style: {}, imageSrc: 'https://penx-assets.invalid/test.png', children: [] },
        ] } } } }))
    stage = 'import capture offline'
    const offline = await failed(['import-page-state', '--capture', captureFile, '--expected-text', text, '--out', join(scratch, 'offline.pen')])
    assert.equal(offline.status, 'partial', JSON.stringify(offline))
    assert.equal(offline.verification.converter, 'portable-dom')
    assert.equal(offline.verification.expectedTextMatched, true)
    assert.equal(offline.verification.assetsChecked, 1)
    assert.match(await readFile(offline.out, 'utf8'), /Portable captured text/u)

    const download = chromium.executablePath()
    const browser = await findBrowser().catch(() => undefined) ?? (await exists(download) ? download : undefined)
    if (!browser) {
      t.diagnostic('No browser was detected. Installed-shape diagnostics and browser-independent capture passed; live URL smoke skipped.')
      return
    }
    stage = 'diagnose ready layout and import via CLI'
    const withBrowser = { PENX_CHROME_PATH: browser }
    const ready = await json(['doctor', '--json'], withBrowser)
    assert.equal(ready.ok, true)
    assert.equal(ready.browser.status, 'found')
    assert.equal(ready.browser.executable, browser)
    assert.match((await cli(['doctor'], withBrowser)).stdout, /公开网页地址　依赖检查通过[\s\S]*单独安装 Pencil 桌面版不会让 PenX 获得该转换器/u)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const publicUrl = `http://127.0.0.1:${server.address().port}/release`
    const cliImport = await json(['import', publicUrl, '--out', join(scratch, 'cli.pen'), '--wait', '0'], withBrowser)
    assert.equal(cliImport.converter, 'portable-dom')
    assert.match(await readFile(cliImport.out, 'utf8'), /Portable release smoke/u)

    // Presence checks are not compatibility claims. A selected but broken legacy
    // pair leaves ordinary CLI imports usable through the installed portable path.
    stage = 'fallback from invalid legacy converter'
    const converter = join(engine, 'node_modules', '@ha', 'headless', 'dist', 'preview-process.mjs')
    const injection = join(engine, 'node_modules', '@ha', 'browser-inject', 'dist', 'index.mjs')
    await mkdir(dirname(converter), { recursive: true })
    await mkdir(dirname(injection), { recursive: true })
    await writeFile(converter, '// pen-import ok rootId= (synthetic marker, not a converter)\n')
    await writeFile(injection, 'throw new Error("Synthetic incompatible legacy browser script")\n')
    const legacy = await json(['doctor', '--json'], withBrowser)
    assert.equal(legacy.optionalPencil.converter.status, 'found')
    assert.equal(legacy.optionalPencil.browserInjection.status, 'found')
    const retried = await json(['import', publicUrl, '--out', join(scratch, 'fallback.pen'), '--wait', '0'], withBrowser)
    assert.equal(retried.converter, 'portable-dom')
    assert.match(retried.fallback, /已改用 PenX 内置转换/u)

    stage = 'import via MCP'
    const mcpEnv = Object.fromEntries(Object.entries({ ...env, ...withBrowser }).filter(([, value]) => typeof value === 'string'))
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [launcher, 'mcp'], env: mcpEnv, stderr: 'inherit' }))
    const args = { url: publicUrl, selector: 'main', expected_text: 'Portable release smoke', wait: 0, file_path: join(scratch, 'mcp.pen') }
    const reply = await mcp.callTool({ name: 'import_page_state', arguments: args }, undefined, { timeout: 120_000 })
    assert.ok(!reply.isError, JSON.stringify(reply.content))
    assert.equal(reply.structuredContent.verification.converter, 'portable-dom')
    assert.equal(reply.structuredContent.verification.expectedTextMatched, true)
    assert.equal(reply.structuredContent.verification.render.status, 'passed')

    stage = 'import via Home bridge'
    const bridgePath = join(lib, 'test-server.mjs')
    await build({ entryPoints: [join(plugin, 'src/host/server.ts')], bundle: true, packages: 'external', format: 'esm', platform: 'node', outfile: bridgePath })
    const { startBridge } = await import(pathToFileURL(bridgePath).href)
    Object.assign(process.env, { ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('PENX_'))), ...withBrowser })
    bridge = await startBridge(runtime)
    const { baseUrl, homeToken } = bridge.handshake
    async function post(path, token, body) {
      const result = await fetch(baseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const payload = await result.json()
      assert.equal(result.status, 200, JSON.stringify(payload))
      return payload
    }
    const view = await post('/v1/sidebar', homeToken, { token: 'new' })
    const host = (name, args) => post('/v1/host', view.token, { name, arguments: args })
    assert.equal((await host('live_canvas_web_import_status', {})).result.available, true)
    const home = (await host('import_live_canvas_webpage', { url: publicUrl, expected_text: 'Portable release smoke', open_files: [] })).result
    assert.equal(home.verification.converter, 'portable-dom')
    assert.equal(home.verification.editableTextMatched, true)
    assert.equal(home.verification.render.status, 'passed')
    process.env.PENX_CHROME_PATH = invalidBrowser
    const blocked = (await host('live_canvas_web_import_status', {})).result
    assert.equal(blocked.available, false)
    assert.equal(blocked.captureAvailable, true)
    assert.match(blocked.message, /PENX_CHROME_PATH/u)
    t.diagnostic('Actual anonymous browser imports passed through CLI, MCP, and Home. Offline asset capture and legacy fallback also passed.')
  } catch (error) {
    throw new Error(`${stage}: ${error.stack || error.message || String(error)}`, { cause: error })
  } finally {
    await mcp.close()
    await bridge?.close()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    if (process.platform !== 'win32') await rm(relay, { recursive: true, force: true })
    await rm(scratch, { recursive: true, force: true })
  }
})
