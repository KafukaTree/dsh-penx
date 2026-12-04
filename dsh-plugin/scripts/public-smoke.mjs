// Install and exercise only the packed archive, from an empty project outside this checkout.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, realpathSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { npmCli } from './stage-dependencies.mjs'

if (process.argv.length !== 3) throw new Error('usage: node dsh-plugin/scripts/public-smoke.mjs <dsh-penx.tgz>')
const archive = await realpath(resolve(process.argv[2]))
assert.match(archive, /\.tgz$/u)
const scratch = await mkdtemp(join(realpathSync.native(process.env.RUNNER_TEMP || tmpdir()), 'penx-public-smoke-'))
const cwd = join(scratch, 'Clean install with spaces')
const home = join(scratch, 'home')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|COMSPEC|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|LANG|LC_ALL|TMP|TEMP|TMPDIR|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432)$/iu.test(key)))
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
  XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'),
  DSH_HOME: join(home, 'dsh'), PENX_RUNTIME_DIR: join(home, 'runtime'), PENX_WORKSPACE_STATE_DIR: join(home, 'workspace'),
  npm_config_userconfig: join(home, 'user.npmrc'), npm_config_globalconfig: join(home, 'global.npmrc'),
  npm_config_cache: join(home, 'npm-cache'), npm_config_registry: 'https://registry.npmjs.org/',
})
// PenX keeps its cross-process Windows lock in the operating system's private
// Local AppData directory. A temporary workspace is not a Windows user profile.
// Keep the actual Windows identity while isolating npm, DSH and board data above.
if (process.platform === 'win32') {
  for (const key of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'USERNAME', 'USERDOMAIN', 'ProgramData', 'PSModulePath']) {
    if (process.env[key]) env[key] = process.env[key]
  }
}

const exec = promisify(execFile)
async function run(command, args, timeout = 90_000) {
  try {
    return (await exec(command, args, { cwd, env, timeout, maxBuffer: 2 ** 20, windowsHide: true })).stdout.trim()
  } catch (error) {
    throw new Error(`${command} exited unsuccessfully\n${error.stdout ?? ''}${error.stderr ?? ''}`, { cause: error })
  }
}

const text = 'PenX clean install smoke 7614'
const editedText = 'This text was edited on disk'
const server = createServer((req, res) => {
  if (req.url !== '/fixture') { res.writeHead(404).end(); return }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end([
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>PenX smoke fixture</title>',
    '<body style="margin:0;background:#fff;color:#182131;font-family:sans-serif">',
    `<main><h1>${text}</h1><p>Captured from a loopback HTTP server.</p></main></body></html>`,
  ].join(''))
})

try {
  await Promise.all([mkdir(cwd), mkdir(home)])
  await Promise.all([writeFile(join(cwd, 'package.json'), '{"private":true}\n'), copyFile(archive, join(cwd, 'release.tgz'))])
  // No npm config, cache, lifecycle hook, or dependency fetch from the user's machine.
  const npm = npmCli()
  // A cold install writes over 10,000 files, which can take several minutes on Windows.
  await run(process.execPath, [npm, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './release.tgz'], 8 * 60_000)
  console.log('Cold offline npm install completed')
  const installed = join(cwd, 'node_modules', 'dsh-penx')
  const launcher = join(installed, 'scripts', 'penx-launcher.mjs')
  const cli = (...args) => run(process.execPath, [launcher, ...args])
  assert.match(await run(process.execPath, [npm, 'exec', '--offline', '--no', '--', 'dsh-penx', '--help']), /import-page-state/u)
  assert.equal(realpathSync.native(await cli('runtime-path')), realpathSync.native(join(installed, 'runtime')))

  const { chromium } = createRequire(launcher)('playwright-core')
  const browser = process.env.PENX_CHROME_PATH || process.env.PENX_IMPORT_CHROME || chromium.executablePath()
  if (existsSync(browser)) env.PENX_CHROME_PATH = browser
  else if (process.env.PENX_CHROME_PATH || process.env.PENX_IMPORT_CHROME) throw new Error('The configured Chromium executable does not exist.')

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/fixture`
  // Fail with the actual browser launch log if the runner's sandbox or browser is misconfigured.
  if (env.PENX_CHROME_PATH) {
    const preflight = await chromium.launch({ executablePath: env.PENX_CHROME_PATH, chromiumSandbox: true, headless: true, timeout: 20_000 })
    try {
      const page = await preflight.newPage()
      const response = await page.goto(url, { timeout: 10_000 })
      assert.equal(response?.status(), 200, 'sandboxed Chromium can reach the loopback test server')
    } finally {
      await preflight.close()
    }
  }
  const board = join(cwd, 'Imported editable board.pen')
  const result = JSON.parse(await cli('import-page-state', '--url', url,
    '--out', board, '--selector', 'main', '--viewport', '480x320', '--wait', '0', '--expected-text', text))
  assert.equal(result.status, 'verified', JSON.stringify(result))
  assert.equal(result.verification.converter, 'portable-dom')
  assert.equal(result.verification.render.status, 'passed')
  assert.equal(result.verification.expectedTextMatched, true)
  assert.equal(result.verification.editableTextMatched, true)
  function find(node, predicate) {
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const match = find(child, predicate)
      if (match) return match
    }
  }
  const document = async () => JSON.parse(await readFile(board, 'utf8'))
  const textLayer = find(await document(), node => node.type === 'text' && node.content === text)
  assert.ok(textLayer?.id, 'loopback heading is saved as a first-class editable text layer')
  await cli('set', board, '--id', textLayer.id, '--json', JSON.stringify({ content: editedText }))
  assert.equal(find(await document(), node => node.id === textLayer.id)?.content, editedText)
  const { version } = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  console.log(`dsh-penx@${version} passed offline TGZ install, loopback page import, and persisted text edit`)
} finally {
  if (server.listening) {
    server.closeAllConnections()
    await new Promise((done, reject) => server.close(error => error ? reject(error) : done()))
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}
