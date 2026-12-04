import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const executable = process.env.PENX_TEST_ELECTRON
if (!executable) throw new Error('Set PENX_TEST_ELECTRON to the executable of an independent Electron runtime.')

const root = fileURLToPath(new URL('../../', import.meta.url))
const directory = await realpath(await mkdtemp(join(tmpdir(), 'penx-electron-import-')))
const captureHtml = `<!doctype html><meta charset="utf-8"><title>Fixture renderer</title>
<style>*{box-sizing:border-box}body{margin:0;font:16px sans-serif;background:#eee;min-height:2400px}aside{height:200px}section{margin:12px;padding:16px;background:white}nav{margin-top:1400px}</style>
<aside>Unselected renderer context</aside>
<section id="capture" hidden><h1>Fixture ready</h1><input value="Initial value"><p class="duplicate">First</p><p class="duplicate">Second</p></section>
<nav>Below the live viewport</nav>
<script>
  const panel = document.querySelector('#capture'); panel.hidden = false;
  panel.querySelector('h1').textContent = location.protocol + ' transient review';
  panel.querySelector('input').value = 'Unsaved fixture value';
  panel.querySelector('input').focus({ preventScroll: true });
  scrollTo(0, 180);
  window.penxPageCapture = {capture() { throw new Error('The app global was read') }};
</script>`
const http = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' })
  response.end(captureHtml)
})

let electron
try {
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const httpUrl = `http://127.0.0.1:${http.address().port}/fixture?private=query#transient`
  const stateFile = join(directory, 'current-state.json')
  const filePage = join(directory, 'renderer.html')
  const app = join(directory, 'fixture.cjs')
  await writeFile(filePage, captureHtml)
  await writeFile(app, `
    const { app, BrowserWindow, protocol } = require('electron');
    const { writeFileSync, renameSync } = require('node:fs');
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
    app.commandLine.appendSwitch('remote-debugging-port', '0');
    protocol.registerSchemesAsPrivileged([{ scheme: 'penx-fixture', privileges: { standard: true, secure: true } }]);
    app.whenReady().then(async () => {
      app.dock?.hide();
      protocol.handle('penx-fixture', () => new Response(${JSON.stringify(captureHtml)}, { headers: { 'Content-Type': 'text/html' } }));
      const windows = await Promise.all(${JSON.stringify([pathToFileURL(filePage).href, 'penx-fixture://local/fixture', httpUrl])}.map(async url => {
        const win = new BrowserWindow({ width: 680, height: 520, show: false, webPreferences: { backgroundThrottling: false } });
        await win.loadURL(url);
        return win;
      }));
      const file = ${JSON.stringify(stateFile)};
      async function record() {
        const state = await Promise.all(windows.map(win => win.webContents.executeJavaScript('({ href: location.href, scroll: scrollY, value: document.querySelector("input").value, focused: document.activeElement.localName, global: typeof window.penxPageCapture.capture })')));
        writeFileSync(file + '.tmp', JSON.stringify(state)); renameSync(file + '.tmp', file);
      }
      await record();
      setInterval(() => record().catch(error => { console.error(error.message); app.exit(2) }), 300);
      console.log('PENX_FIXTURE_READY');
    }).catch(error => { console.error(error.message); app.exit(1) });`)

  let log = ''
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
  electron = spawn(executable, [app], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env })
  electron.on('error', error => { log += error.message })
  for (const stream of [electron.stdout, electron.stderr]) stream.on('data', chunk => { log += chunk.toString() })
  let port
  for (let retry = 0; retry < 200 && electron.exitCode === null; retry += 1) {
    port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(log)?.[1]
    if (port && log.includes('PENX_FIXTURE_READY')) break
    await delay(100)
  }
  assert(port && log.includes('PENX_FIXTURE_READY'), log)
  const endpoint = `http://localhost:${port}`
  const initialState = JSON.parse(await readFile(stateFile, 'utf8'))
  for (const renderer of initialState) assert.deepEqual({ ...renderer, href: '' }, { href: '', scroll: 180, value: 'Unsaved fixture value', focused: 'input', global: 'function' })

  const entry = join(directory, 'operations.mjs')
  await symlink(join(root, 'dsh-plugin', 'node_modules'), join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  await build({ entryPoints: [join(root, 'dsh-plugin/src/operations.ts')], outfile: entry, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node22' })
  const { runTool } = await import(pathToFileURL(entry))
  const list = value => runTool(root, 'list_page_states', { electron_endpoint: value })
  const capture = (renderer, options = {}) => runTool(root, 'import_page_state', {
    electron_endpoint: endpoint, target_id: renderer.target_id, file_path: join(directory, `${renderer.target_id}.pen`), ...options,
  })
  for (const invalid of ['https://localhost:1', 'http://2130706433:1', 'http://localhost:1/json', 'http://localhost:1?foo', 'http://name@127.0.0.1:1']) {
    await assert.rejects(list(invalid), /must be an HTTP loopback origin/u)
  }
  const discovered = await list(endpoint)
  assert.equal(discovered.source, 'electron')
  assert.equal(discovered.targets.length, 3)
  assert(discovered.targets.every(target => target.title === 'Fixture renderer' && !/[?#]/u.test(target.url)))
  await assert.rejects(capture({ target_id: 'stale-target' }), /not a current Electron renderer/u)

  for (const renderer of discovered.targets) {
    const protocol = new URL(renderer.url).protocol
    const result = await capture(renderer, { ...(protocol === 'file:' && { selector: '#capture' }), expected_text: `${protocol} transient review` })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.source, 'electron')
    assert.equal(result.target_id, renderer.target_id)
    assert.equal(result.verification.expectedTextMatched, true)
    assert.equal(result.verification.captureScope, protocol === 'file:' ? 'region' : 'viewport')
    assert.equal(result.url, protocol === 'http:' ? new URL('/fixture', httpUrl).href : 'https://renderer.invalid/')
    const board = await readFile(result.out, 'utf8')
    assert.match(board, /Unsaved fixture value/u)
    assert.doesNotMatch(board, /Unselected renderer context|private=query|renderer\.html|Below the live viewport/u)
  }

  const [renderer] = discovered.targets
  for (const [selector, reason] of [['.duplicate', /more than one element/u], ['nav', /visible bounds/u], ['#absent', /no element/u], ['[', /Invalid CSS/u]]) {
    const file = join(directory, 'blocked.pen')
    const result = await capture(renderer, { selector, file_path: file })
    assert.equal(result.status, 'blocked', JSON.stringify(result))
    assert.match(result.reason, reason)
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  }
  const wrongText = await capture(renderer, { expected_text: 'Absent marker', file_path: join(directory, 'wrong-text.pen') })
  assert.equal(wrongText.status, 'blocked')
  await delay(350)
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')), initialState)
  const targetIds = result => result.targets.map(target => target.target_id).sort()
  assert.deepEqual(targetIds(await list(endpoint)), targetIds(discovered))
  console.log('Electron renderer discovery and file, custom-protocol, HTTP, region, and live state checks passed.')
} finally {
  if (electron?.pid && electron.exitCode === null && electron.signalCode === null) {
    const exited = once(electron, 'exit')
    electron.kill()
    await exited
  }
  await new Promise(resolve => http.close(resolve))
  await rm(directory, { recursive: true, force: true })
}
