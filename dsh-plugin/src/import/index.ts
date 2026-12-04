import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, cp, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { BrowserOverrideError, pencilAppCandidates } from '../../scripts/runtime-paths.mjs'
import { commitDesign, readDesign } from '../design-storage'
import { newDocument } from '../design/document'
import { errorCode, isSnapshot, requireNodePath, type JsonObject } from '../mcp-document'
import { pencilDirectories } from '../pencil-resources'
import { findChrome } from '../render/browser'
import { readCapture } from './page-capture'
import { convertPortable } from './portable'
import { prepareSvgPaints } from './svg-paints'

interface CaptureOptions {
  url: string
  viewport: string
  wait: number
  x?: number
  y?: number
  /** Chrome profile name (under the Chrome user-data root) or an absolute profile dir to reuse login state. */
  profile?: string
  /** Run the capture browser headed (some bot-protected sites only pass with a real window). */
  headless?: boolean
}

interface ImportOptions extends CaptureOptions { out?: string }

interface ConversionRuntime {
  converter: string
  appFolderPath: string
}

interface PageImportRuntime {
  capture: string
  chrome: string
  pencil?: ConversionRuntime & { injection: string }
}

export class PageImportError extends Error {
  constructor(readonly stage: 'capture' | 'convert', readonly httpStatus?: number) {
    super(httpStatus === undefined ? stage === 'capture' ? '无法启动浏览器或抓取网页。请运行 dsh-penx doctor，并检查该网址能否在未登录的新浏览器会话中打开。' : '网页转换未完成。'
      : `The webpage returned HTTP ${httpStatus}.`)
  }
}

const execute = promisify(execFile)
export const importChildLimits = { timeout: 240_000, maxBuffer: 8 * 1024 * 1024 }
const isFile = (file: string) => access(file, constants.R_OK).then(() => stat(file)).then(info => info.isFile(), () => false)

/** Output marker the bundled Pencil converter prints when it succeeds. */
const IMPORT_DRIVER_MARKER = 'pen-import ok rootId='
/** Protocol value for the optional legacy converter, not an installed Pencil version check. */
const PENCIL_HOST_VERSION = '1.2.24'

const chromeUserDataRoot = () => process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
  : join(process.env.LOCALAPPDATA ?? join(homedir(), '.config'), 'Google', 'Chrome')
const profileCacheRoot = () => process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'PenX', 'auth-profile')
  : join(homedir(), '.penx', 'auth-profile')
const ignoredProfilePath = /(^|[\\/])(Cache|Code Cache|GPUCache|DawnGraphiteCache|DawnWebGPUCache|GrShaderCache|ShaderCache|Service Worker|Application Cache|File System)([\\/]|$)/

/**
 * Resolve a Chrome profile for authenticated capture. An absolute existing directory is
 * used directly; otherwise the value names a profile under Chrome's user-data root, which
 * is copied once into a cache dir (Chrome holds a lock on the live profile).
 */
async function ensureProfileDir(value: string): Promise<string> {
  if (await stat(value).then(info => info.isDirectory(), () => false)) {
    return realpath(value).catch(() => resolve(value))
  }
  const base = chromeUserDataRoot()
  const source = join(base, value)
  if (!await stat(source).then(info => info.isDirectory(), () => false)) {
    throw new Error(`Chrome profile "${value}" was not found under ${base}`)
  }
  const slug = value.replace(/[^A-Za-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '') || 'default'
  const dest = join(profileCacheRoot(), slug)
  if (await stat(join(dest, 'Default', 'Cookies')).then(() => true, () => false)) return dest
  await mkdir(dest, { recursive: true })
  await cp(join(base, 'Local State'), join(dest, 'Local State')).catch(() => {})
  await cp(source, join(dest, 'Default'), { recursive: true, filter: path => !ignoredProfilePath.test(path) }).catch(() => {})
  return dest
}

export function parseWebpageUrl(value: string) {
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
  return url
}

export function webpageName(url: URL) {
  return url.hostname.replace(/[^a-z0-9.-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 200) || 'site'
}

async function hasImportDriver(converter: string) {
  const file = await open(converter, 'r')
  try {
    const { size } = await file.stat()
    const tail = Buffer.alloc(Math.min(size, 65_536))
    await file.read(tail, 0, tail.length, size - tail.length)
    return tail.includes(IMPORT_DRIVER_MARKER)
  } finally {
    await file.close()
  }
}

async function pencilAppResources() {
  const { configured, apps } = pencilAppCandidates()
  for (const candidate of configured ? [configured] : apps.map(app => app.resource)) {
    const path = await realpath(candidate).catch(() => undefined)
    if (path && (await isFile(path) || configured && await stat(path).then(info => info.isDirectory(), () => false))) return path
  }
}

async function* pencilImportDrivers(root: string) {
  for (const candidate of pencilDirectories(root)) {
    // Node checks the invoked path against the converter's canonical read permission.
    const engine = await realpath(candidate).catch(() => undefined)
    if (!engine) continue
    const converter = join(engine, 'node_modules/@ha/headless/dist/preview-process.mjs')
    const injection = join(engine, 'node_modules/@ha/browser-inject/dist/index.mjs')
    if (await hasImportDriver(converter).catch(() => false)) yield { engine, converter, injection: await isFile(injection) ? injection : undefined }
  }
}

export async function conversionRuntime(root: string) {
  const appFolderPath = await pencilAppResources()
  if (!appFolderPath) return
  for await (const driver of pencilImportDrivers(root)) return { ...driver, appFolderPath }
}

async function browserConversionRuntime(root: string): Promise<PageImportRuntime['pencil']> {
  const appFolderPath = await pencilAppResources()
  if (!appFolderPath) return
  for await (const driver of pencilImportDrivers(root)) {
    if (driver.injection) return { ...driver, injection: driver.injection, appFolderPath }
  }
}

export async function inspectOptionalPencil(root: string) {
  const { configured, apps } = pencilAppCandidates()
  const appFolderPath = await pencilAppResources()
  let appPath: string | undefined
  for (const { installed } of apps) {
    const present = process.platform === 'darwin' ? await stat(installed).then(info => info.isDirectory(), () => false) : await isFile(installed)
    if (present) { appPath = installed; break }
  }
  let converter: string | undefined, injection: string | undefined
  for await (const driver of pencilImportDrivers(root)) {
    converter ??= driver.converter
    if (driver.injection) { converter = driver.converter; injection = driver.injection; break }
  }
  return { appPath, appFolderPath, configured, converter, injection }
}

export async function inspectImportBrowser() {
  try {
    const executable = await findChrome()
    if (executable) return { status: 'found' as const, executable, message: '已找到浏览器可执行文件，未测试启动。' }
    return { status: 'missing' as const, message: '未找到 Chrome、Edge、Chromium 或 Brave。请安装其中一个浏览器，或将 PENX_CHROME_PATH 设为浏览器可执行文件的完整路径后重启 DSH。' }
  } catch (error) {
    if (!(error instanceof BrowserOverrideError)) throw error
    return { status: 'invalid_override' as const, override: error.key,
      message: `${error.key} 指向无效的浏览器。请删除该设置以自动检测，或将它改为 chrome.exe、msedge.exe 等浏览器可执行文件的完整路径后重启 DSH。` }
  }
}

export async function inspectPortableImporter(root: string) {
  const capture = join(root, 'pen-import', 'capture.mjs')
  let playwright = false
  try { playwright = Boolean(createRequire(capture).resolve('playwright-core')) } catch { /* Allow the development layout too. */ }
  if (!playwright) playwright = (await Promise.all(['dsh-plugin', 'clip'].map(dir => isFile(join(root, dir, 'node_modules', 'playwright-core', 'index.mjs'))))).some(Boolean)
  const files = await Promise.all(['pen-import/capture.mjs', 'pen-import/current-page.js', 'pen-import/dev-source.mjs', 'clip/frame_snapshot.mjs']
    .map(async name => ({ name, present: await isFile(join(root, name)) })))
  return { capture, files, playwright, canCaptureUrl: playwright && files[0]!.present && files[1]!.present }
}

export async function pageImportRuntime(root: string): Promise<{ runtime: PageImportRuntime } | { message: string }> {
  const [browser, portable] = await Promise.all([inspectImportBrowser(), inspectPortableImporter(root)])
  if (!portable.canCaptureUrl) return { message: '网页抓取组件不完整。请重新安装完整的 PenX npm 包，并运行 dsh-penx doctor 检查缺失项。' }
  if (browser.status !== 'found') return { message: browser.message }
  return { runtime: { capture: portable.capture, chrome: browser.executable } }
}

export async function importPage(root: string, options: ImportOptions) {
  const page = parseWebpageUrl(options.url)
  if (!page) throw new Error('import needs an HTTP or HTTPS URL')
  if (!/^[1-9]\d*x[1-9]\d*$/u.test(options.viewport)) throw new Error('--viewport must use positive dimensions like 1440x900')
  const setup = await pageImportRuntime(root)
  if ('message' in setup) throw new Error(setup.message)
  const safeHost = webpageName(page)
  const requested = resolve(options.out || `import-${safeHost}.pen`)
  await mkdir(dirname(requested), { recursive: true })
  const destination = await realpath(requested).catch(async error => {
    if (errorCode(error) !== 'ENOENT') throw error
    return join(await realpath(dirname(requested)), basename(requested))
  })
  if (isSnapshot(destination)) throw new Error('History snapshots are read-only.')
  const original = await readDesign(destination).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error
    return null
  })
  const pencil = await browserConversionRuntime(root)
  if (options.profile && !pencil) throw new Error('旧版 --profile 导入需要单独配置本机 Pencil 转换器。请运行 dsh-penx doctor。公开网页请去掉 --profile，当前页面也可导出 .penx-capture.json 后导入。')
  const profile = options.profile ? await ensureProfileDir(options.profile) : undefined
  const captureOptions = { ...options, url: page.href, ...(profile && { profile }) }
  let fellBack = false
  const result = await convertWebpage({ ...setup.runtime, pencil }, captureOptions, dirname(destination), original?.data).catch(error => {
    if (options.profile || !pencil || !(error instanceof PageImportError) || error.httpStatus) throw error
    fellBack = true
    return convertWebpage(setup.runtime, captureOptions, dirname(destination), original?.data)
  })
  const { data, rootId, warnings, converter, assetDirectory } = result
  let published = false
  try {
    const { revision } = await commitDesign(destination, data, original ? { expectedRevision: original.revision } : { createOnly: true })
    published = true
    return { ok: true, url: options.url, out: requested, rootId, warnings, converter, created: original === null, revision,
      ...(fellBack ? { fallback: '本机 Pencil 转换器未能完成导入，已改用 PenX 内置转换。' } : {}) }
  } finally {
    if (assetDirectory && !published) await rm(assetDirectory, { recursive: true, force: true })
  }
}

export function childEnvironment(scratch: string): NodeJS.ProcessEnv {
  const keys = /^(?:path|lang|lc_all|tz|systemroot|systemdrive|windir|comspec|pathext)$/iu
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.test(key)))
  return { ...inherited, HOME: scratch, TMPDIR: scratch, XDG_CACHE_HOME: scratch, XDG_CONFIG_HOME: scratch,
    ...(process.platform === 'win32' && { USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch, TEMP: scratch, TMP: scratch }) }
}

export async function runImportChild(args: string[], options: Omit<ExecFileOptionsWithStringEncoding, 'encoding'>) {
  const env = process.versions.electron ? { ...(options.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' } : options.env
  const pending = execute(process.execPath, args, { ...options, env, encoding: 'utf8' })
  const closed = new Promise<void>(resolve => pending.child.once('close', resolve))
  try { return await pending }
  finally { await closed }
}

export async function convertPayload(runtime: ConversionRuntime, payloadPath: string, staged: string, browserPreviewsFolder: string,
  options: { x?: number; y?: number; signal?: AbortSignal; flags?: string[]; env?: NodeJS.ProcessEnv } = {}) {
  const config = {
    inputPath: staged, outputPath: staged, payloadPath, hostVersion: PENCIL_HOST_VERSION,
    appFolderPath: runtime.appFolderPath, browserPreviewsFolder, x: options.x, y: options.y,
  }
  options.signal?.throwIfAborted()
  const { stdout, stderr } = await runImportChild([...(options.flags ?? []), runtime.converter, JSON.stringify(config)], {
    ...importChildLimits, signal: options.signal, cwd: dirname(staged), env: { ...(options.env ?? process.env), PEN_DRIVER: 'import' },
  }).catch(() => { throw new PageImportError('convert') })
  const report = new RegExp(`${IMPORT_DRIVER_MARKER}(\\S+) warnings=(\\d+)`, 'u').exec(stdout + stderr)
  if (!report) throw new PageImportError('convert')
  try {
    const { data } = await readDesign(staged)
    const rootId = report[1]!
    requireNodePath(data, rootId)
    return { data, rootId, warnings: Number(report[2]) }
  } catch {
    throw new PageImportError('convert')
  }
}

export async function convertWebpage(runtime: PageImportRuntime, options: CaptureOptions, outputFolder: string, original?: JsonObject, signal?: AbortSignal) {
  const scratch = await mkdtemp(join(tmpdir(), 'penx-import-'))
  const staged = join(outputFolder, `.penx-import-${randomUUID()}.pen`)
  try {
    const urlPath = join(scratch, 'url')
    const payloadPath = join(scratch, 'payload.json')
    const browserPreviewsFolder = join(scratch, 'previews')
    await mkdir(browserPreviewsFolder)
    await writeFile(urlPath, options.url, { flag: 'wx', mode: 0o600 })
    const { capture, chrome, pencil } = runtime
    if (!pencil && options.profile) throw new Error('A Chrome profile requires the local Pencil conversion engine.')
    signal?.throwIfAborted()
    await runImportChild([capture, `--url-file=${urlPath}`, payloadPath, options.viewport, String(options.wait), ...(pencil ? [] : ['--page-state-portable'])], {
      ...importChildLimits, signal, cwd: scratch, env: {
        ...(pencil ? process.env : childEnvironment(scratch)), PENX_IMPORT_CHROME: chrome,
        ...(pencil && { PENX_IMPORT_INJECTION: pencil.injection }),
        ...(options.profile && { PENX_IMPORT_PROFILE: options.profile }),
        ...(options.headless === false && { PENX_IMPORT_HEADLESS: '0' }),
      },
    }).catch(error => {
      const status = /^capture-http-status ([45]\d\d)$/mu.exec(String(error.stderr ?? ''))
      throw new PageImportError('capture', status && status[1] ? Number(status[1]) : undefined)
    })
    if (!pencil) {
      const envelope = await readCapture(payloadPath, true)
      const { data, rootId, assets, warnings } = convertPortable(envelope, original, options.x, options.y)
      const { previews, unavailable } = await prepareSvgPaints(requireNodePath(data, rootId).at(-1)!, assets, signal)
      for (const [preview, png] of previews) assets.set(preview, png)
      if (unavailable) warnings.push(`${unavailable} SVG image asset(s) could not be prepared for the native editor.`)
      const name = `penx-assets-${randomUUID()}`
      const assetDirectory = assets.size ? join(outputFolder, name) : undefined
      if (assetDirectory) {
        await mkdir(assetDirectory, { mode: 0o700 })
        try {
          for (const [asset, bytes] of assets) await writeFile(join(assetDirectory, asset), bytes, { flag: 'wx', mode: 0o600 })
          attachPortableResources(data, name, new Set(assets.keys()), rootId)
        } catch (error) {
          await rm(assetDirectory, { recursive: true, force: true })
          throw error
        }
      }
      return { data, rootId, warnings: new Set([...envelope.warnings, ...warnings]).size, converter: 'portable-dom' as const, assetDirectory }
    }
    await writeFile(staged, JSON.stringify(original ?? { ...newDocument(), fileToken: randomUUID() }), { flag: 'wx', mode: 0o600 })
    try {
      return { ...await convertPayload(pencil, payloadPath, staged, browserPreviewsFolder, { x: options.x, y: options.y, signal }), converter: 'pencil' as const, assetDirectory: undefined }
    } finally {
      await rm(staged, { force: true })
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

function attachPortableResources(data: JsonObject, folder: string, names: ReadonlySet<string>, rootId: string) {
  const root = requireNodePath(data, rootId).at(-1)!
  function visit(value: unknown) {
    if (Array.isArray(value)) { for (const child of value) visit(child); return }
    if (typeof value !== 'object' || !value) return
    const node = value as JsonObject
    if (typeof node.url === 'string' && names.has(node.url)) node.url = `${folder}/${node.url}`
    for (const child of Object.values(node)) visit(child)
  }
  visit(root)
}
