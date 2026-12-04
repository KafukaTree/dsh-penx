import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { displayFiles, packRelease } from './pack-release.mjs'
import { runtimeAdditions, runtimeFiles } from './runtime-files.mjs'
import { npmCli, productionPackages, runNpm } from './stage-dependencies.mjs'

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'archive-only': { type: 'boolean' }, 'offline-smoke': { type: 'boolean' }, release: { type: 'boolean' }, 'private-fixtures': { type: 'boolean' }, dsh: { type: 'boolean' }, previous: { type: 'string' } },
})
if (positionals.length !== 1 || ((options['archive-only'] || options['offline-smoke']) && (options.dsh || options.previous || options.release || (options['archive-only'] && options['offline-smoke']))) || (options['private-fixtures'] && !options.release)) {
  throw new Error('usage: npm run verify:release -- /absolute/package.tgz [--dsh] [--private-fixtures] [--previous /absolute/old-package.tgz]\n       npm run test:package -- /absolute/package.tgz [--archive-only | --offline-smoke | --dsh] [--previous /absolute/old-package.tgz]')
}
const archive = realpathSync(resolve(positionals[0]))
const previous = options.previous && realpathSync(resolve(options.previous))
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-penx-install-test-'))
const cwd = join(scratch, 'work outside checkout')
const home = join(scratch, 'home')
const documentsDirectory = join(scratch, 'documents')
const patch = join(scratch, 'isolated-profile.yml')
mkdirSync(cwd)
mkdirSync(home)
mkdirSync(documentsDirectory)
writeFileSync(patch, JSON.stringify([
  { id: 'session-telemetry-otel', disabled: true },
  { id: 'product-analytics', disabled: true },
  { id: 'workspace-controller', config: { documentsDirectory } },
]))
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(NODE_PATH|NODE_OPTIONS|PENX_.*|PLAYWRIGHT_.*|PYTHONPATH|PYTHONHOME|VIRTUAL_ENV)$/iu.test(key)))
const env = {
  ...inherited,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(home, 'AppData', 'Local'),
  XDG_CONFIG_HOME: join(scratch, 'config'),
  XDG_CACHE_HOME: join(scratch, 'cache'),
  XDG_DATA_HOME: join(scratch, 'data'),
  DSH_HOME: join(scratch, 'dsh-home'),
  DSH_AGENTS_HOME: join(scratch, 'agents'),
  DSH_TELEMETRY_DISABLED: '1',
  PENX_RUNTIME_DIR: join(scratch, 'PenX runtime'),
  PENX_WORKSPACE_STATE_DIR: join(scratch, 'workspace-state'),
  PENX_LIVE_RUNTIME_DIR: join(process.platform === 'win32' ? scratch : '/tmp', `penx-relay-${process.pid}-${scratch.split('-').at(-1)}`),
  PENX_IMPORT_CACHE_DIR: join(scratch, 'empty-pencil-cache'),
  PLAYWRIGHT_BROWSERS_PATH: join(scratch, 'empty-playwright-cache'),
  npm_config_cache: join(scratch, 'npm-cache'),
  UV_CACHE_DIR: join(scratch, 'uv-cache'),
}
mkdirSync(env.PENX_IMPORT_CACHE_DIR)
mkdirSync(env.PLAYWRIGHT_BROWSERS_PATH)

function run(command, args, { allowFailure = false, timeout = 120_000, environment = env } = {}) {
  const result = spawnSync(command, args, { cwd, env: environment, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  if (!allowFailure && result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? result.signal})\n${result.stdout}${result.stderr}`)
  }
  return result
}

// Inspect paths with npm's own UTF-8 tar reader. Windows system tar can reject
// Chinese entry names even when npm installs the complete archive successfully.
async function readArchive(file) {
  const { list } = createRequire(npmCli())('tar')
  const files = []
  const text = new Map()
  await list({ file, strict: true, onentry(entry) {
    const name = entry.path
    files.push(name)
    if (!['package/package.json', 'package/README.md', 'package/cordis.patch.yml'].includes(name) &&
        !(name.startsWith('package/lib/') && name.endsWith('.map'))) return
    const chunks = []
    entry.on('data', chunk => chunks.push(chunk))
    entry.on('end', () => text.set(name, Buffer.concat(chunks).toString('utf8')))
  } })
  const manifest = JSON.parse(text.get('package/package.json'))
  assert.equal(manifest.name, 'dsh-penx')
  return { files, text, manifest }
}

async function checkArchive() {
  const { files, text, manifest } = await readArchive(archive)
  const listed = files.sort()
  const expected = [
    'LICENSE', 'README.md', 'THIRD_PARTY.md', 'cordis.patch.yml', 'package.json',
    ...displayFiles,
    'scripts/penx-launcher.mjs', 'scripts/runtime-paths.mjs', 'runtime/manifest.json',
    ...[...runtimeFiles, ...Object.keys(runtimeAdditions)].map(file => `runtime/${file}`),
  ].map(file => `package/${file}`).sort()
  // lib holds the entry modules, shared chunks, source maps, and the generated MCP validators.
  const library = listed.filter(file => file.startsWith('package/lib/'))
  const dependencyFiles = listed.filter(file => file.startsWith('package/node_modules/'))
  assert.deepEqual(listed.filter(file => !file.startsWith('package/lib/') && !file.startsWith('package/node_modules/')), expected)
  const validators = 'package/lib/mcp-validators.cjs'
  assert.ok(library.includes(validators), `archive is missing ${validators}`)
  for (const file of library.filter(file => file !== validators)) {
    assert.match(file, /^package\/lib\/(chunks\/)?[\w.-]+\.js(\.map)?$/u, `unexpected lib file ${file}`)
    if (file.endsWith('.map')) {
      const map = JSON.parse(text.get(file))
      assert.equal(map.sourceRoot, undefined)
      for (const source of map.sources) assert.match(source, /^(?:\.\.\/){1,2}(?:src|scripts|node_modules)\/[^:\\]+$/u)
    }
  }
  for (const entry of ['index', 'client', 'runtime', 'mcp', 'bridge', 'cli']) {
    assert.ok(listed.includes(`package/lib/${entry}.js`), `archive is missing lib/${entry}.js`)
    assert.ok(listed.includes(`package/lib/${entry}.js.map`), `archive is missing lib/${entry}.js.map`)
  }
  assert.ok(listed.every(file => !/\.pyc?$|requirements|\/venv\//u.test(file)), 'archive contains no Python inputs')
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.scripts, undefined)
  assert.equal(manifest.devDependencies, undefined)
  assert.deepEqual([...manifest.bundleDependencies].sort(), Object.keys(manifest.dependencies).sort())
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.dependencies, lock.packages[''].dependencies)
  const locked = productionPackages(lock)
  const manifestPattern = /^package\/(node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*)\/package\.json$/u
  assert.deepEqual(dependencyFiles.flatMap(file => manifestPattern.exec(file)?.[1] ?? []).sort(), locked.map(([key]) => key).sort())
  assert.ok(dependencyFiles.every(file => !/\/\.local-browsers\/|\.(?:exe|dll|node|dylib|so|asar)$/iu.test(file)), 'bundled packages contain no browser or platform binary')
  for (const pkg of ['@modelcontextprotocol/sdk', 'ajv', 'lucide-static', 'parse5', 'playwright-core']) {
    assert.ok(dependencyFiles.some(file => new RegExp(`^package/node_modules/${pkg}/(?:copying|licen[cs]e|notice)(?:\\.[^/]+)?$`, 'iu').test(file)), `${pkg} license is missing`)
  }
  const readme = text.get('package/README.md')
  assert.ok(readme.includes(`dsh-penx-${manifest.version}.tgz`), 'install example names this release')
  assert.doesNotMatch(readme, /dsh-penx(?:-VERSION\.tgz|@VERSION)/u)
  assert.match(text.get('package/cordis.patch.yml'), /@deepseek-ai\/dsh-mcp-manager\/server[\s\S]*toolLoading: on-demand/)
  console.log(`Archive allowlist verified for ${manifest.name}@${manifest.version}`)
  return manifest
}

async function checkColdGlobalInstall() {
  const prefix = join(scratch, 'npm global install')
  const modules = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules')
  const installed = join(modules, 'dsh-penx')
  mkdirSync(modules, { recursive: true })
  const npmEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/iu.test(key)))
  const npmArgs = ['install', '--global', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', prefix,
    '--userconfig', join(home, 'empty.npmrc'), '--globalconfig', join(home, 'empty-global.npmrc')]
  // Give the dry-run and real installation distinct nonexistent caches so the
  // dry-run never primes the cache for the actual global install.
  for (const mode of ['dry-run', 'install']) {
    const cache = join(scratch, `unpopulated npm ${mode} cache`)
    assert.ok(!existsSync(cache))
    runNpm([...npmArgs, '--cache', cache, ...(mode === 'dry-run' ? ['--dry-run'] : []), archive], { cwd, env: npmEnv })
    if (mode === 'dry-run') assert.ok(!existsSync(installed))
  }
  const launcher = join(installed, 'scripts', 'penx-launcher.mjs')
  const bin = process.platform === 'win32' ? join(prefix, 'dsh-penx.cmd') : join(prefix, 'bin', 'dsh-penx')
  assert.ok(existsSync(bin), 'npm created the platform CLI shim')
  assert.equal(run(process.execPath, [launcher, 'runtime-path']).stdout.trim(), join(installed, 'runtime'))
  const help = process.platform === 'win32' ? run(process.execPath, [launcher, '--help']) : run(bin, ['--help'])
  assert.match(help.stdout, /new|usage/iu)
  const doctor = JSON.parse(run(process.execPath, [launcher, 'doctor', '--json']).stdout)
  assert.equal(doctor.portableImporter.status, 'ready')
  assert.equal(doctor.browser.status, 'found')
  assert.equal(doctor.optionalPencil.converter.status, 'not_detected')
  const installedRequire = createRequire(join(installed, 'package.json'))
  const { Client } = installedRequire('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = installedRequire('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'penx-cold-install-test', version: '1.0.0' })
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [launcher, 'mcp'], cwd, env, stderr: 'inherit' }))
    const { tools } = await client.listTools()
    assert.ok(tools.some(tool => tool.name === 'import_page_state'), 'bundled SDK negotiates with installed stdio server')
  } finally {
    await client.close()
  }

  // A real Chromium visit to a local fixture must result in editable layers from
  // the first-party converter, not merely a successful exit or available CLI.
  const browserFixture = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>Fresh install</title><style>button{border:0}</style></head><body><main><h1>Portable import from a clean install</h1><button>Fixture action</button></main></body></html>')
  })
  browserFixture.listen(0, '127.0.0.1')
  await once(browserFixture, 'listening')
  try {
    const out = join(cwd, 'Cold install offline page.pen')
    const { stdout } = await promisify(execFile)(process.execPath, [launcher, 'import-page-state', '--url', `http://127.0.0.1:${browserFixture.address().port}/`,
      '--selector', 'main', '--expected-text', 'Portable import from a clean install', '--viewport', '640x480', '--wait', '0', '--out', out],
    { cwd, env, timeout: 90_000 })
    const info = JSON.parse(stdout)
    assert.equal(info.verification.converter, 'portable-dom', stdout)
    assert.equal(info.verification.expectedTextMatched, true, stdout)
    assert.equal(info.verification.editableTextMatched, true, stdout)
    const content = JSON.parse(readFileSync(out, 'utf8'))
    const layers = node => [node, ...(node.children ?? []).flatMap(layers)]
    assert.ok(layers(content).some(node => node.type === 'text' && node.content === 'Portable import from a clean install'))
  } finally {
    browserFixture.closeAllConnections()
    await new Promise(resolve => browserFixture.close(resolve))
  }
  console.log('Cold npm dry-run, global install, bundled SDK over stdio, and editable import with portable-dom passed')
}

async function waitFor(action, message) {
  const stop = Date.now() + 20_000
  while (Date.now() < stop) {
    const result = await action()
    if (result) return result
    await delay(100)
  }
  throw new Error(message)
}

async function checkBridge(home, headers, board, expectManaged) {
  const request = (suffix, init = {}) => fetch(`${home}/dsh-penx/${suffix}`, {
    ...init, headers: { ...headers, 'x-dsh-penx': '1', ...init.headers }, signal: AbortSignal.timeout(3000),
  })
  if (expectManaged) {
    const available = await waitFor(async () => {
      const response = await request('mcp-status')
      const result = await response.json()
      return result.state === 'available' && result
    }, 'official DSH MCP connector never became available')
    assert(available.toolCount >= 5)
    console.log(`Official DSH connector discovered ${available.toolCount} MCP tools`)
  }
  const response = await request('home', { method: 'POST' })
  assert.equal(response.status, 200)
  const { url } = await response.json()
  const link = new URL(url)
  assert.equal(link.hostname, '127.0.0.1')
  assert.equal(link.pathname, '/v1/home')
  const page = await fetch(link, { signal: AbortSignal.timeout(3000) })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /id="workspace-home"/)
  const state = await fetch(new URL('/v1/host', link), {
    method: 'POST', signal: AbortSignal.timeout(3000),
    headers: { 'authorization': `Bearer ${link.hash.slice(1)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'list_live_canvas_home', arguments: {} }),
  })
  assert.equal(state.status, 200, await state.text())
  const canvas = await request('open', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: board }),
  })
  assert.equal(canvas.status, 200, await canvas.text())

  // Route split parity: every branch of the composed route table must still answer.
  const health = await request('health')
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)
  assert.equal((await request('canvases')).status, 200)
  // `/status` needs a canvasId, so a structured 4xx proves the route reached the bridge.
  assert.ok((await request('status')).status < 500)
  const emptyOpen = await request('open', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  })
  assert.equal(emptyOpen.status, 400)
  assert.equal((await emptyOpen.json()).error, 'file is required')
  const unknown = await request('nope')
  assert.equal(unknown.status, 404)
  const unguarded = await fetch(`${home}/dsh-penx/health`, { signal: AbortSignal.timeout(3000) })
  // DSH may answer 401 itself before our route runs; either way the header is required.
  assert.notEqual(unguarded.status, 200)
  console.log('Bridge home served HTML, authenticated workspace data, opened the saved board, and answered every route')
}

async function checkDsh(profile, board, { ready = true, native = false } = {}) {
  const workspaceStateDir = native ? mkdtempSync(join(scratch, 'native-workspace-')) : env.PENX_WORKSPACE_STATE_DIR
  const child = spawn('dsh', ['--profile', profile, '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd, env: { ...env, PENX_WORKSPACE_STATE_DIR: workspaceStateDir }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopped = once(child, 'close')
  stopped.catch(() => {})
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  try {
    const announced = await waitFor(() => stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/[^\s]+)/)?.[1], 'DSH did not announce an isolated test URL')
    const url = new URL(announced)
    const signIn = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) })
    assert.equal(signIn.status, 303)
    const cookie = signIn.headers.getSetCookie()[0]?.split(';')[0]
    assert(cookie, 'DSH launch URL issues a browser cookie')
    if (ready) {
      await checkBridge(url.origin, { cookie }, board, true)
      if (native) {
        const response = await fetch(new URL('/dsh-penx/home', url), { method: 'POST',
          headers: { cookie, 'x-dsh-penx': '1', 'x-dsh-penx-sidebar': '1' }, signal: AbortSignal.timeout(3000) })
        assert.equal(response.status, 200)
        const { url: homeUrl } = await response.json()
        const { verifyNativeWorkspace } = await import('./native-workspace-test.mjs')
        await verifyNativeWorkspace({ homeUrl, workspaceStateDir, dshUrl: announced, dshCookie: cookie })
      }
    } else {
      const request = endpoint => fetch(new URL(`/dsh-penx/${endpoint}`, url), {
        headers: { cookie, 'x-dsh-penx': '1' }, signal: AbortSignal.timeout(3000),
      })
      const health = await request('health')
      assert.equal(health.status, 503)
      assert.match((await health.json()).error, /setup/)
      const mcp = await request('mcp-status')
      assert.equal(mcp.status, 200)
      assert.equal((await mcp.json()).state, 'unavailable')
      console.log('Before setup, DSH keeps the sidebar available and reports the MCP runtime as unavailable')
    }
  } catch (error) {
    throw new Error(`Isolated DSH web verification failed\n${stderr}`, { cause: error })
  } finally {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    try { await stopped } finally { clearTimeout(timer) }
  }
}

async function checkStandalone(launcher, board) {
  const child = spawn(process.execPath, [launcher, 'bridge', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const stopped = once(child, 'close')
  stopped.catch(() => {})
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  try {
    const line = await waitFor(() => stdout.includes('\n') && stdout.split('\n')[0], `bridge did not start: ${stderr}`)
    const { baseUrl, homeToken } = JSON.parse(line)
    const page = await fetch(`${baseUrl}/v1/home?host=browser`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /id="workspace-home"/)
    assert(homeToken)
    const status = await fetch(`${baseUrl}/v1/open`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: board }),
    })
    assert.equal(status.status, 200, await status.text())
    console.log('Packaged bridge served home HTML and opened the saved board')
  } finally {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    try { await stopped } finally { clearTimeout(timer) }
  }
}

async function checkInstallation(manifest) {
  const profile = 'penx-package-test'
  const dsh = options.dsh
  const original = previous || archive
  const originalVersion = previous ? (await readArchive(previous)).manifest.version : manifest.version
  const profileDir = dsh ? join(env.DSH_HOME, 'profiles', profile) : cwd
  const installed = join(profileDir, 'node_modules/dsh-penx')
  const launcher = join(installed, 'scripts/penx-launcher.mjs')
  const cli = (args, options) => run(process.execPath, [launcher, ...args], options)
  const setup = () => run(process.execPath, [launcher, 'setup']).stdout.trim()
  const runtimePath = () => run(process.execPath, [launcher, 'runtime-path']).stdout.trim()
  const pnpmStore = join(scratch, 'empty DSH pnpm store')
  const pnpmFlags = ['--store-dir', pnpmStore, '--ignore-scripts', ...(previous ? [] : ['--offline'])]
  const install = (file) => dsh ? run('dsh', ['plugin', '--profile', profile, 'add', ...pnpmFlags, file])
    : runNpm(['install', ...(previous ? [] : ['--offline']), '--ignore-scripts', '--no-audit', '--no-fund', file], { cwd, env })
  // pnpm remove accepts --store-dir but not the add-only --offline/--ignore-scripts flags.
  const uninstall = () => dsh ? run('dsh', ['plugin', '--profile', profile, 'remove', '--store-dir', pnpmStore, manifest.name])
    : runNpm(['uninstall', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', manifest.name], { cwd, env })
  if (dsh) {
    console.log(`DSH ${run('dsh', ['--version']).stdout.trim()}`)
    run('dsh', ['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
    assert.ok(!existsSync(pnpmStore))
  } else {
    writeFileSync(join(cwd, 'package.json'), '{"private":true}\n')
  }
  install(original)
  const legacy = previous && /^0\.[12]\./u.test(originalVersion)
  if (legacy) {
    assert.match(cli(['--help'], { allowFailure: true }).stderr, /setup/)
    setup()
    assert(runtimePath().startsWith(`${env.PENX_RUNTIME_DIR}/`))
  } else {
    assert.match(cli(['--help']).stdout, /new|usage/iu)
    assert.equal(runtimePath(), join(installed, 'runtime'))
  }
  const initialRuntime = runtimePath()
  const board = join(cwd, 'Installed test board.pen')
  const smoke = fileURLToPath(new URL('installed-mcp-test.mjs', import.meta.url))
  const checkMcp = (target, mode) => process.stdout.write(run(process.execPath, [smoke, launcher, target, mode]).stdout)
  const checkCandidate = () => {
    const integrity = fileURLToPath(new URL('edit-integrity.test.mjs', import.meta.url))
    process.stdout.write(run(process.execPath, [integrity, '--candidate', installed]).stdout)
    if (options['private-fixtures']) {
      const client = fileURLToPath(new URL('../../live-probe/client_chip_test.mjs', import.meta.url))
      process.stdout.write(run(process.execPath, [client], { environment: { ...env, PENX_CLIENT_BUNDLE: join(installed, 'lib/client.js') } }).stdout)
    }
    const compatibility = fileURLToPath(new URL('../src/cli/commands.test.mjs', import.meta.url))
    process.stdout.write(run(process.execPath, [compatibility, runtimePath(), launcher], {
      environment: { ...env, PENX_CLI_TEST_RENDER: '1' }, timeout: 300_000,
    }).stdout)
    const pageState = fileURLToPath(new URL('page-state-mcp-test.mjs', import.meta.url))
    process.stdout.write(run(process.execPath, [pageState, launcher], {
      timeout: 600_000,
    }).stdout)
  }
  checkMcp(board, previous ? 'previous' : 'candidate')
  if (options.release && !previous) checkCandidate()
  if (dsh) await checkDsh(profile, board, { native: options['private-fixtures'] && !previous })
  else await checkStandalone(launcher, board)

  const history = JSON.parse(cli(['history', board, '--track']).stdout)
  assert.equal(history.tracked, true)
  const design = JSON.parse(readFileSync(board, 'utf8'))
  cli(['set', board, '--id', design.children[0].id, '--json', '{"name":"After tracking"}'])
  const tracked = JSON.parse(cli(['history', board]).stdout)
  assert.equal(tracked.versions[0].revision, history.current.revision)
  mkdirSync(env.PENX_WORKSPACE_STATE_DIR, { recursive: true })
  const savedState = join(env.PENX_WORKSPACE_STATE_DIR, 'recent.json')
  writeFileSync(savedState, `${JSON.stringify({ [board]: 1 })}\n`)
  const checks = new Map([board, savedState, join(cwd, '.penx-history', 'Installed test board.pen', `${history.current.revision}.pen`)]
    .map(file => [file, readFileSync(file)]))
  const preserved = () => {
    for (const [file, bytes] of checks) assert.deepEqual(readFileSync(file), bytes)
  }
  const candidate = previous ? { path: archive, version: manifest.version }
    : packRelease(scratch, { version: '999.0.0-test.0', payloadMarker: 'Upgrade rehearsal marker' })
  assert.notEqual(candidate.version, originalVersion, 'use two distinct versions to check upgrade and rollback')
  install(candidate.path)
  assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'))).version, candidate.version)
  assert.equal(runtimePath(), join(installed, 'runtime'))
  if (previous) {
    checkMcp(join(cwd, 'Candidate MCP test.pen'), 'candidate')
    if (options.release) checkCandidate()
    if (!dsh) await checkStandalone(launcher, board)
  } else {
    assert.match(cli(['skill', 'local', '--detail', 'full']).stdout, /Upgrade rehearsal marker/)
  }
  if (dsh) await checkDsh(profile, board, { native: options['private-fixtures'] && !!previous })
  preserved()

  install(original)
  assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'))).version, originalVersion)
  assert.equal(runtimePath(), initialRuntime)
  setup()
  assert.doesNotMatch(cli(['skill', 'local']).stdout, /Upgrade rehearsal marker/)
  if (dsh) await checkDsh(profile, board)
  preserved()

  uninstall()
  assert(!existsSync(installed))
  assert.equal(existsSync(initialRuntime), Boolean(legacy))
  preserved()
  console.log('Upgrade, rollback, and uninstall preserved board, history, and workspace bytes')
}

try {
  const manifest = await checkArchive()
  if (!options['archive-only']) await checkColdGlobalInstall()
  if (!options['archive-only'] && !options['offline-smoke']) await checkInstallation(manifest)
} finally {
  rmSync(scratch, { recursive: true, force: true })
  rmSync(env.PENX_LIVE_RUNTIME_DIR, { recursive: true, force: true })
}
