import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { findBrowser, resolvePenProcess } from './runtime-paths.mjs'

const existing = (...files) => async candidate => files.includes(candidate)

test('finds an Edge executable in Program Files (x86) with mixed-case Windows variables', async () => {
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  assert.equal(await findBrowser({ platform: 'win32', home: 'C:\\Users\\PenX',
    env: { 'ProgramFiles(X86)': 'C:\\Program Files (x86)' }, probe: existing(edge) }), edge)
})

test('finds Chrome installed per-user and Windows executable names on PATH', async () => {
  const chrome = 'D:\\Profiles\\Pen X\\Google\\Chrome\\Application\\chrome.exe'
  assert.equal(await findBrowser({ platform: 'win32', home: 'D:\\Profiles\\Pen X',
    env: { LocalAppData: 'D:\\Profiles\\Pen X' }, probe: existing(chrome) }), chrome)
  const chromium = 'D:\\Browser Tools\\chromium.exe'
  assert.equal(await findBrowser({ platform: 'win32', home: 'D:\\Profiles\\Pen X',
    env: { Path: '"D:\\Browser Tools";C:\\Tools' }, probe: existing(chromium) }), chromium)
})

test('honors explicit browser paths and reports invalid overrides before scanning', async () => {
  const chrome = 'D:\\Browser Tools\\chrome.exe'
  const chromium = 'C:\\Profiles\\PenX\\chrome.exe'
  const options = { platform: 'win32', home: 'C:\\Profiles\\PenX', probe: existing(chrome, chromium) }
  assert.equal(await findBrowser({ ...options,
    env: { Penx_Chrome_Path: '"D:\\Browser Tools\\chrome.exe"', PENX_IMPORT_CHROME: '~\\chrome.exe' } }), chrome)
  assert.equal(await findBrowser({ ...options, env: { PENX_IMPORT_CHROME: '~\\chrome.exe' } }), chromium)
  await assert.rejects(findBrowser({ ...options, env: { PENX_CHROME_PATH: 'missing', Path: 'D:\\Browser Tools' } }), /PENX_CHROME_PATH/u)
})

test('finds Linux Chromium and Edge and a per-user macOS app', async () => {
  assert.equal(await findBrowser({ platform: 'linux', env: { PATH: '/usr/local/sbin' }, home: '/home/penx',
    probe: existing('/snap/bin/chromium') }), '/snap/bin/chromium')
  assert.equal(await findBrowser({ platform: 'linux', env: { PATH: '/opt/net' }, home: '/home/penx',
    probe: existing('/opt/net/microsoft-edge-stable') }), '/opt/net/microsoft-edge-stable')
  const app = '/Users/penx/Applications/Chromium.app/Contents/MacOS/Chromium'
  assert.equal(await findBrowser({ platform: 'darwin', env: {}, home: '/Users/penx', probe: existing(app) }), app)
})

test('checks executability and rejects a browser path that is a directory', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'penx-browser-discovery-'))
  try {
    const browser = join(root, 'chrome')
    await writeFile(browser, '#!/bin/sh\n', { mode: 0o600 })
    await assert.rejects(findBrowser({ env: { PENX_CHROME_PATH: root } }), /PENX_CHROME_PATH/u)
    await assert.rejects(findBrowser({ env: { PENX_CHROME_PATH: browser } }), /PENX_CHROME_PATH/u)
    await chmod(browser, 0o700)
    assert.equal(await findBrowser({ env: { PENX_CHROME_PATH: 'chrome', PATH: root } }), browser)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('uses the real Pen npm entry point on Windows and normalizes child PATH', async () => {
  const prefix = 'C:\\Users\\PenX\\AppData\\Roaming\\npm'
  const entry = `${prefix}\\node_modules\\@pen.dev\\cli\\dist\\index.mjs`
  const node = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'
  const process = await resolvePenProcess({ platform: 'win32', home: 'C:\\Users\\PenX', node, electron: true,
    env: { Path: 'C:\\Program Files\\nodejs', SYSTEMROOT: 'C:\\Windows', AppData: 'C:\\Users\\PenX\\AppData\\Roaming' },
    probe: async (file, readable) => readable && file === entry })
  assert.deepEqual(process.args, [entry])
  assert.equal(process.file, node)
  assert.equal(process.env.PATH, `${prefix};C:\\Program Files\\nodejs`)
  assert.equal(process.env.Path, undefined)
  assert.equal(process.env.SYSTEMROOT, 'C:\\Windows')
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
})

test('accepts an actual Windows pen executable and rejects arbitrary cmd scripts', async () => {
  const file = 'C:\\Pen Tools\\pen.exe'
  const options = { platform: 'win32', home: 'C:\\Users\\PenX', probe: existing(file) }
  const launch = await resolvePenProcess({ ...options, env: { PENX_PEN_CLI: '"C:\\Pen Tools\\pen.exe"' } })
  assert.equal(launch.file, file)
  assert.deepEqual(launch.args, [])
  await assert.rejects(resolvePenProcess({ ...options, env: { PENX_PEN_CLI: 'C:\\Pen Tools\\custom.cmd' }, probe: async () => true }), /PENX_PEN_CLI/u)
})

test('common launcher preserves stdin, argv, environment and exit through the fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'penx-launcher-'))
  try {
    const scripts = join(root, 'scripts')
    const lib = join(root, 'lib')
    const runtime = join(root, 'runtime')
    await Promise.all([mkdir(scripts), mkdir(lib), mkdir(runtime)])
    await Promise.all([
      copyFile(new URL('./penx-launcher.mjs', import.meta.url), join(scripts, 'penx-launcher.mjs')),
      copyFile(new URL('./runtime-paths.mjs', import.meta.url), join(scripts, 'runtime-paths.mjs')),
      writeFile(join(root, 'package.json'), '{"type":"module"}'),
      writeFile(join(runtime, 'manifest.json'), '{}'),
      writeFile(join(runtime, 'penx_live.html'), ''),
      writeFile(join(lib, 'cli.js'), [
        'if (process.argv.includes("wait")) { console.log("ready"); setInterval(() => {}, 1000) }',
        'else {',
        'const chunks = []',
        'for await (const chunk of process.stdin) chunks.push(chunk)',
        'console.log(JSON.stringify({args: process.argv.slice(2), env: process.env.PENX_LAUNCHER_TEST, stdin: Buffer.concat(chunks).toString()}))',
        'console.error("fixture stderr")',
        'process.exitCode = 17',
        '}',
      ].join('\n')),
    ])
    const bootstrap = join(root, 'fallback.mjs')
    await writeFile(bootstrap, 'process.execve = undefined\nawait import("./scripts/penx-launcher.mjs")\n')
    const child = spawn(process.execPath, [bootstrap, 'render', 'file with spaces'],
      { env: { ...process.env, PENX_LAUNCHER_TEST: 'preserved' } })
    child.stdin.end('fixture stdin')
    const stdout = [], stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    assert.deepEqual(await once(child, 'close'), [17, null])
    assert.deepEqual(JSON.parse(Buffer.concat(stdout).toString()), {
      args: [await realpath(runtime), 'render', 'file with spaces'], env: 'preserved', stdin: 'fixture stdin',
    })
    assert.match(Buffer.concat(stderr).toString(), /fixture stderr/u)
    if (process.platform !== 'win32') {
      const waiting = spawn(process.execPath, [bootstrap, 'wait'])
      const closed = once(waiting, 'close')
      assert.deepEqual(await Promise.race([once(waiting.stdout, 'data').then(([chunk]) => chunk.toString().trim()), closed]), 'ready')
      waiting.kill('SIGTERM')
      assert.deepEqual(await closed, [143, null])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('bridge uses the running Node even with no Node on PATH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'penx-bridge-runtime-'))
  try {
    const fixture = join(root, 'handshake.mjs')
    await writeFile(fixture, [
      'console.log(JSON.stringify({ok:true,baseUrl:"http://127.0.0.1:12345",pid:process.pid, executable:process.execPath}))',
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const bundle = join(root, 'bridge-process.mjs')
    await build({ entryPoints: [fileURLToPath(new URL('../src/host/bridge-process.ts', import.meta.url))], outfile: bundle,
      bundle: true, platform: 'node', format: 'esm' })
    const { createBridgeProcess } = await import(pathToFileURL(bundle).href)
    const bridge = createBridgeProcess({ script: fixture, root, bundled: false })
    const oldPath = process.env.PATH
    try {
      process.env.PATH = root
      const handshake = await bridge.ensure()
      assert.equal(handshake.executable, process.execPath)
      assert.ok(handshake.pid > 0)
    } finally {
      if (oldPath === undefined) delete process.env.PATH
      else process.env.PATH = oldPath
      bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('release connector supplies DSH with an executable, arguments, and Electron Node mode separately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'penx-mcp-runtime-'))
  try {
    const bundle = join(root, 'runtime.mjs')
    await build({ entryPoints: [fileURLToPath(new URL('../src/runtime.ts', import.meta.url))], outfile: bundle,
      bundle: true, platform: 'node', format: 'esm' })
    const { apply } = await import(pathToFileURL(bundle).href)
    let spec
    apply({ provide(name, value) { assert.equal(name, 'penxRuntime'); spec = value } })
    assert.equal(spec.mcpCommand, process.execPath)
    assert.deepEqual(spec.mcpEnv, process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
    assert.equal(spec.mcpArgs.length, 2)
    assert.equal(spec.mcpArgs[1], spec.root)
    const connector = await readFile(new URL('./connector.patch.yml', import.meta.url), 'utf8')
    for (const [field, value] of [['command', 'mcpCommand'], ['args', 'mcpArgs'], ['env', 'mcpEnv'], ['cwd', 'root']]) {
      assert.ok(connector.includes(`${field}: !!js ctx.penxRuntime.${value}`), `${field} must use the PenX runtime provider`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
