import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, parse, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolvePenProcess } from '../../scripts/runtime-paths.mjs'
import { PAGE_VERSION } from '../design/document'
import { projectPageDocument } from '../design/pages'
import { isObject, parseExactDocument, pythonQuote, requireUniqueKeys, type JsonObject } from '../mcp-document'
import { assetDirectory, decodePath } from './assets'

const run = promisify(execFile)
const EXTENSIONS = { PNG: 'png', JPEG: 'jpg', WEBP: 'webp', PDF: 'pdf', SVG: 'svg' } as const
type Format = keyof typeof EXTENSIONS
const FORMATS = new Map<string, string>([
  ...Object.entries(EXTENSIONS).map(([format, ext]): [string, string] => [`.${ext}`, format]), ['.jpeg', 'JPEG'],
])

interface NativeOptions {
  file: string
  out?: string
  format?: string
  scale?: number
  ui?: boolean
  wait?: number
  signal?: AbortSignal
}

class NativeExportFailure extends Error {}

async function exportHeadless(input: string, stage: string, format: Format, scale?: number, signal?: AbortSignal) {
  const cli = await resolvePenProcess()
  const args = [...cli.args, '--in', input, '--export', stage, '--export-type', format.toLowerCase()]
  if (scale !== undefined) args.push('--export-scale', String(scale))
  let detail = ''
  try {
    const result = await run(cli.file, args, { env: cli.env, signal, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
    detail = result.stderr.trim() || result.stdout.trim()
  } catch (error) {
    signal?.throwIfAborted()
    const result = error as Error & { stdout?: string; stderr?: string; killed?: boolean }
    detail = result.stderr?.trim() || result.stdout?.trim() || result.message
    if (result.killed) throw new Error(`pen CLI export timed out: ${detail.slice(-700)}`)
    throw new NativeExportFailure(`pen CLI did not produce a fresh ${format}: ${detail.slice(-700) || 'no output file'}`)
  }
  const info = await stat(stage).catch(() => undefined)
  if (!info?.isFile() || !info.size) {
    throw new NativeExportFailure(`pen CLI did not produce a fresh ${format}: ${detail.slice(-700) || 'no output file'}`)
  }
  return stage
}

function localPath(uri: string, directory: string): string | undefined {
  if (uri.startsWith('file:')) {
    try { return fileURLToPath(uri) } catch { return undefined }
  }
  if (!uri || uri.startsWith('//') || uri.includes('\0')) return undefined
  if (process.platform === 'win32' && isAbsolute(uri)) return resolve(directory, uri)
  if (/^[a-z][a-z\d+.-]*:/iu.test(uri)) return undefined
  const path = decodePath(uri.split(/[?#]/u, 1)[0] ?? '')
  return path && !path.includes('\0') ? resolve(directory, path) : undefined
}

// Some image and shader URLs are supplied by string variables or instance overrides.
// Preserve their spelling and binding by mirroring only referenced local files in the temporary tree.
function resourceUris(node: unknown, result: Set<string>, resource = false): void {
  if (typeof node === 'string') {
    if (resource && node && !node.startsWith('$') && !node.startsWith('#')) result.add(node)
  } else if (Array.isArray(node)) {
    for (const value of node) resourceUris(value, result, resource)
  } else if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      resourceUris(value, result, resource || ['url', 'scriptUri', 'uniforms', 'variables'].includes(key))
    }
  }
}

async function stagePageDocument(source: string, data: JsonObject, folder: string, signal?: AbortSignal): Promise<string> {
  const documents = new Map<string, string>()
  const assets = new Set<string>()
  const tree = join(folder, 'documents')
  function stagedPath(path: string) {
    if (process.platform !== 'win32') return join(tree, path)
    const { root } = parse(path)
    return join(tree, encodeURIComponent(root.toLowerCase()), path.slice(root.length))
  }

  async function stage(file: string, document: JsonObject): Promise<string> {
    signal?.throwIfAborted()
    const directory = assetDirectory(file)
    const target = join(stagedPath(directory), `.penx-${documents.size}${file.endsWith('.lib.pen') ? '.lib.pen' : '.pen'}`)
    documents.set(file, target)
    await mkdir(dirname(target), { recursive: true })
    const view = document.version === PAGE_VERSION ? projectPageDocument(document) : { ...document }
    if (isObject(document.imports)) {
      const imports = { ...document.imports }
      for (const [alias, uri] of Object.entries(imports)) {
        if (typeof uri !== 'string') continue
        const path = localPath(uri, directory)
        if (!path) continue
        const library = await realpath(path).catch(() => undefined)
        if (!library) {
          imports[alias] = pathToFileURL(path).href
          continue
        }
        let staged = documents.get(library)
        if (!staged) {
          const loaded = parseExactDocument(await readFile(library))
          requireUniqueKeys(loaded)
          staged = await stage(library, loaded.data)
        }
        imports[alias] = pathToFileURL(staged).href
      }
      view.imports = imports
    }
    const uris = new Set<string>()
    resourceUris(document, uris)
    for (const uri of uris) {
      if (isAbsolute(uri) || uri.startsWith('file:')) continue
      const path = localPath(uri, directory)
      if (!path || assets.has(path)) continue
      assets.add(path)
      if (!(await stat(path).catch(() => undefined))?.isFile()) continue
      const link = stagedPath(path)
      await mkdir(dirname(link), { recursive: true })
      if (process.platform === 'win32') await copyFile(path, link)
      else await symlink(path, link)
    }
    await writeFile(target, JSON.stringify(view), { flag: 'wx', mode: 0o600 })
    return target
  }
  return stage(source, data)
}

async function exportSavedFile(file: string, folder: string, format: Format, options: NativeOptions) {
  const suffix = EXTENSIONS[format]
  try {
    return await exportHeadless(file, join(folder, `preview.${suffix}`), format, options.scale, options.signal)
  } catch (error) {
    if (!(error instanceof NativeExportFailure)) throw error
    const document = parseExactDocument(await readFile(file))
    if (document.data.version !== PAGE_VERSION) throw error
    requireUniqueKeys(document)
    const input = await stagePageDocument(await realpath(file), document.data, folder, options.signal)
    return exportHeadless(input, join(folder, `pages.${suffix}`), format, options.scale, options.signal)
  }
}

async function exportViaMenu(input: string, folder: string, format: Format, wait: number): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('UI export requires Pen.app on macOS')
  await run('/usr/bin/open', ['-a', 'Pen', input], { timeout: 30_000 })
  await setTimeout(3500)
  // Direct the native save dialog into a private staging directory. Existing
  // exports in Downloads are unrelated to this invocation.
  const script = `on run argv
set targetDirectory to item 1 of argv
set exportFormat to item 2 of argv
tell application "System Events"
  tell process "Pen"
    set frontmost to true
    delay 0.4
    keystroke "a" using command down
    delay 0.6
    tell menu item "将所选内容导出为…" of menu "文件" of menu bar 1
      click menu item exportFormat of its menu
    end tell
    delay 1.5
    keystroke "g" using {command down, shift down}
    delay 0.4
    keystroke targetDirectory
    delay 0.4
    keystroke return
    delay 0.6
    keystroke return
  end tell
end tell
end run`
  for (let attempt = 0; attempt < 3; attempt++) {
    await run('/usr/bin/osascript', ['-e', script, folder, format === 'WEBP' ? 'WebP' : format], { timeout: 30_000 })
    const deadline = performance.now() + (attempt === 2 ? wait : 8) * 1000
    while (performance.now() < deadline) {
      const names = await readdir(folder)
      const produced = names.filter(name => FORMATS.get(extname(name).toLowerCase()) === format).sort().at(-1)
      if (produced) {
        await run('/usr/bin/osascript', ['-e', 'tell application "System Events" to tell process "Pen" to keystroke "w" using command down'], { timeout: 15_000 })
        return join(folder, produced)
      }
      await setTimeout(500)
    }
  }
  throw new Error('UI export did not produce a file after 3 attempts')
}

export async function nativeExport(_root: string, options: NativeOptions) {
  const file = resolve(options.file)
  const input = await stat(file, { bigint: true }).catch(() => undefined)
  if (!input?.isFile()) throw new Error(`input .pen file not found: ${options.file}`)
  const suffix = options.out ? extname(options.out).toLowerCase() : ''
  const expected = FORMATS.get(suffix)
  const requested = options.format?.toUpperCase() || expected || 'PNG'
  if (!Object.hasOwn(EXTENSIONS, requested)) throw new Error(`format must be one of [${Object.keys(EXTENSIONS).sort().map(pythonQuote).join(', ')}]`)
  const format = requested as Format
  if (expected && expected !== format) throw new Error(`output extension ${suffix} does not match ${format}`)
  if (options.scale !== undefined && (options.scale <= 0 || !Number.isFinite(options.scale))) {
    throw new Error('export scale must be a positive finite number')
  }
  const extension = extname(file)
  const stem = extension ? file.slice(0, -extension.length) : file
  const out = resolve(options.out ?? `${stem}-native.${EXTENSIONS[format]}`)
  const existing = await stat(out, { bigint: true }).catch(() => undefined)
  if (existing && input.ino === existing.ino && input.dev === existing.dev) {
    throw new Error('export output must be different from the input .pen file')
  }
  if (out.toLowerCase().endsWith('.pen')) throw new Error('export output must use an image or PDF path, not .pen')
  await mkdir(dirname(out), { recursive: true })
  const folder = await mkdtemp(join(dirname(out), '.penx-export-'))
  try {
    const staged = options.ui ? await exportViaMenu(file, folder, format, options.wait ?? 25)
      : await exportSavedFile(file, folder, format, options)
    options.signal?.throwIfAborted()
    await rename(staged, out)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
  return { ok: true as const, out }
}
