import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'

export function bundledRuntime(packageRoot) {
  const root = join(packageRoot, 'runtime')
  return existsSync(join(root, 'manifest.json')) ? { root } : undefined
}

function environmentValue(env, name, platform) {
  if (platform !== 'win32') return env[name]
  // Node uses the first lexicographically sorted key when spawning on Windows.
  const key = Object.keys(env).sort().find(key => key.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : env[key]
}

function pathEntries(env, platform) {
  const path = platform === 'win32' ? win32 : posix
  const value = environmentValue(env, 'PATH', platform) ?? (platform === 'win32' ? '' : '/usr/bin:/bin')
  return value.split(path.delimiter).map(entry => cleanPath(entry, env, platform)).filter(Boolean)
}

function cleanPath(value, env, platform) {
  const path = value.trim().replace(/^"(.*)"$/u, '$1')
  return platform === 'win32' ? path.replace(/%([^%]+)%/gu, (match, key) => environmentValue(env, key, platform) ?? match) : path
}

function configuredPaths(value, env, platform, home, suffixes) {
  const path = platform === 'win32' ? win32 : posix
  let command = cleanPath(value, env, platform)
  if (!command) return []
  if (command === '~') command = home
  else if ((platform === 'win32' ? /^~[/\\]/u : /^~\//u).test(command)) command = path.join(home, command.slice(2))
  const names = platform === 'win32' && !path.extname(command) ? suffixes.map(suffix => `${command}${suffix}`) : [command]
  if (platform === 'win32' ? /[:/\\]/u.test(command) : command.includes('/')) return names.map(name => path.resolve(name))
  return pathEntries(env, platform).flatMap(dir => names.map(name => path.resolve(dir, name)))
}

async function executableFile(file, platform, readable = false) {
  try {
    await access(file, readable || platform === 'win32' ? constants.R_OK : constants.X_OK)
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

async function firstFile(paths, probe) {
  for (const path of new Set(paths)) {
    if (await probe(path)) return path
  }
}

export class BrowserOverrideError extends Error {
  constructor(key) {
    super(`${key} must point to an executable Chrome, Chromium, Edge, or Brave browser.`)
    this.name = 'BrowserOverrideError'
    this.key = key
  }
}

function windowsSystemDrive(env) {
  return [environmentValue(env, 'SystemDrive', 'win32'), environmentValue(env, 'SystemRoot', 'win32')]
    .map(path => path?.trim().match(/^[a-z]:/iu)?.[0]).find(Boolean) ?? 'C:'
}

function windowsInstallRoots(env, home) {
  const drive = windowsSystemDrive(env)
  return ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']
    .map(key => cleanPath(environmentValue(env, key, 'win32') ?? '', env, 'win32'))
    .concat(`${drive}\\Program Files`, `${drive}\\Program Files (x86)`, win32.join(home, 'AppData', 'Local'))
    .filter(path => win32.isAbsolute(path))
}

function registeredBrowserPath(output) {
  // Ignore the registry value label, which reg.exe localizes.
  return /^\s*[^\r\n]*?\s+REG_(?:EXPAND_)?SZ[\t ]+([^\r\n]+)$/mu.exec(output)?.[1]
}

async function windowsRegisteredBrowsers(env) {
  // The pure path resolver can also be exercised on non-Windows hosts.
  if (process.platform !== 'win32') return []
  const directory = cleanPath(environmentValue(env, 'SystemRoot', 'win32') ?? `${windowsSystemDrive(env)}\\Windows`, env, 'win32')
  if (!win32.isAbsolute(directory)) return []
  const reg = win32.join(directory, 'System32', 'reg.exe')
  const browsers = ['chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe']
  return (await Promise.all(browsers.flatMap(name => [
    ['HKCU'], ['HKLM', '/reg:64'], ['HKLM', '/reg:32'],
  ].map(([hive, view]) => new Promise(resolve => {
    execFile(reg, ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`, '/ve', ...(view ? [view] : [])],
      { encoding: 'utf8', timeout: 1200, windowsHide: true }, (error, stdout) => resolve(error ? undefined : registeredBrowserPath(stdout)))
  }))))).filter(Boolean)
}

export async function findBrowser({ platform = process.platform, env = process.env, home = homedir(),
  probe = file => executableFile(file, platform), registeredPaths = () => windowsRegisteredBrowsers(env) } = {}) {
  for (const key of ['PENX_CHROME_PATH', 'PENX_IMPORT_CHROME']) {
    const value = environmentValue(env, key, platform)
    if (!value?.trim()) continue
    const candidates = configuredPaths(value, env, platform, home, ['.exe'])
    const file = await firstFile(candidates.filter(file => platform !== 'win32' || /\.exe$/iu.test(file)), probe)
    if (file) return file
    throw new BrowserOverrideError(key)
  }

  const path = platform === 'win32' ? win32 : posix
  const candidates = []
  let names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge',
    'microsoft-edge-stable', 'brave-browser', 'brave-browser-stable']
  if (platform === 'darwin') {
    const apps = ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser']
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      candidates.push(...apps.map(app => path.join(root, `${app}.app`, 'Contents', 'MacOS', app)))
    }
  } else if (platform === 'win32') {
    const roots = windowsInstallRoots(env, home)
    const apps = [['Google', 'Chrome', 'Application', 'chrome.exe'], ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
      ['Chromium', 'Application', 'chrome.exe'], ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe']]
    for (const app of apps) candidates.push(...roots.map(root => path.join(root, ...app)))
    names = [...apps.map(app => app.at(-1)), 'chromium.exe']
  }
  const dirs = pathEntries(env, platform)
  if (platform === 'linux') dirs.push('/usr/local/bin', '/usr/bin', '/snap/bin')
  candidates.push(...dirs.flatMap(dir => names.map(name => path.resolve(dir, name))))
  const standard = await firstFile(candidates, probe)
  if (standard || platform !== 'win32') return standard
  const registered = (await registeredPaths()).map(path => cleanPath(path, env, platform))
    .filter(path => win32.isAbsolute(path) && /\.exe$/iu.test(path))
  return firstFile(registered, probe)
}

export function pencilAppCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const path = platform === 'win32' ? win32 : posix
  const configured = cleanPath(environmentValue(env, 'PENX_IMPORT_APP_PATH', platform) ?? '', env, platform)
  const appNames = ['Pencil', 'Pen']
  let apps = []
  if (platform === 'win32') {
    const user = cleanPath(environmentValue(env, 'LOCALAPPDATA', platform) ?? '', env, platform)
    const roots = [...windowsInstallRoots(env, home), path.join(home, 'AppData', 'Local', 'Programs')]
    if (path.isAbsolute(user)) roots.push(path.join(user, 'Programs'))
    apps = [...new Set(roots)].flatMap(dir => appNames.map(name => {
      const app = path.join(dir, name)
      return { installed: path.join(app, `${name}.exe`), resource: path.join(app, 'resources', 'app.asar') }
    }))
  } else if (platform === 'darwin') {
    apps = ['/Applications', path.join(home, 'Applications')].flatMap(dir => [...appNames].reverse().map(name => {
      const installed = path.join(dir, `${name}.app`)
      return { installed, resource: path.join(installed, 'Contents', 'Resources', 'app.asar') }
    }))
  }
  return { apps, configured: configured ? path.resolve(configured) : undefined }
}

export async function resolvePenProcess({ platform = process.platform, env = process.env, home = homedir(),
  node = process.execPath, electron = Boolean(process.versions.electron),
  probe = (file, readable) => executableFile(file, platform, readable) } = {}) {
  const path = platform === 'win32' ? win32 : posix
  const configured = environmentValue(env, 'PENX_PEN_CLI', platform)
  const candidates = configured ? configuredPaths(configured, env, platform, home, ['.exe', '.cmd'])
    : pathEntries(env, platform).flatMap(dir => (platform === 'win32' ? ['pen.exe', 'pen.cmd'] : ['pen'])
      .map(name => path.resolve(dir, name)))
  if (!configured && platform === 'win32') {
    const npmPrefix = environmentValue(env, 'npm_config_prefix', platform)
    const appData = environmentValue(env, 'APPDATA', platform)
    for (const prefix of [npmPrefix, appData && path.join(appData, 'npm')].filter(Boolean)) {
      candidates.push(path.join(prefix, 'pen.exe'), path.join(prefix, 'pen.cmd'))
    }
  }
  if (!configured && platform !== 'win32') {
    const versionsDir = path.join(env.NVM_DIR || path.join(home, '.nvm'), 'versions', 'node')
    const names = await readdir(versionsDir).catch(() => [])
    const versions = names.filter(name => /^v\d+(?:\.\d+)*$/u.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    candidates.push(...versions.map(version => path.join(versionsDir, version, 'bin', 'pen')))
  }
  for (const candidate of new Set(candidates)) {
    const dir = path.dirname(candidate)
    const extension = path.extname(candidate).toLowerCase()
    let script = /^(?:\.mjs|\.cjs|\.js)$/u.test(extension) ? candidate : undefined
    if (platform === 'win32' && extension === '.cmd' && /^pen(?:cil)?\.cmd$/iu.test(path.basename(candidate))) {
      // npm on Windows emits .cmd shims; the published @pen.dev/cli bin is a Node module.
      script = path.join(dir, 'node_modules', '@pen.dev', 'cli', 'dist', 'index.mjs')
    }
    if (!script && platform === 'win32' && extension !== '.exe') continue
    if (!await probe(script ?? candidate, Boolean(script))) continue
    const childEnv = { ...env }
    if (platform === 'win32') {
      for (const key of Object.keys(childEnv)) {
        if (key.toUpperCase() === 'PATH') delete childEnv[key]
      }
    }
    childEnv.PATH = [dir, ...pathEntries(env, platform)].join(path.delimiter)
    if (script && electron) childEnv.ELECTRON_RUN_AS_NODE = '1'
    return script ? { file: node, args: [script], env: childEnv } : { file: candidate, args: [], env: childEnv }
  }
  if (configured) throw new Error('PENX_PEN_CLI must point to an executable Pen CLI or its JavaScript entry point.')
  throw new Error('Pen CLI not found. Install @pen.dev/cli or set PENX_PEN_CLI to its executable or JavaScript entry point.')
}
