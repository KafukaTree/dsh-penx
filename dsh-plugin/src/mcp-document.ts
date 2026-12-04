import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { getSystemErrorMessage } from 'node:util'
import { parseExactJson } from './design/exact-json'
import { windowsAbsolutePath } from './windows'

export type JsonObject = Record<string, unknown>

export interface SavedDocument {
  data: JsonObject
  revision: string
  numberSources?: WeakMap<object, Map<string, string>>
}

export const revisionPattern = /^[0-9a-f]{64}(?![\s\S])/u

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

export function pythonQuote(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  const escaped = value.replace(/[\\'"\p{C}\p{Z}]/gu, char => {
    if (char === quote || char === '\\') return `\\${char}`
    if (char === '\n') return '\\n'
    if (char === '\r') return '\\r'
    if (char === '\t') return '\\t'
    if (char === ' ' || char === "'" || char === '"') return char
    const code = char.codePointAt(0) ?? 0
    if (code <= 0xff) return '\\x' + code.toString(16).padStart(2, '0')
    if (code <= 0xffff) return '\\u' + code.toString(16).padStart(4, '0')
    return '\\U' + code.toString(16).padStart(8, '0')
  })
  return quote + escaped + quote
}

export function readErrorMessage(error: unknown): string {
  const cause = error as (NodeJS.ErrnoException & { path?: string }) | undefined
  if (cause?.errno && cause.path !== undefined) {
    const systemMessage = cause.code === 'EISDIR' ? 'is a directory' : getSystemErrorMessage(cause.errno)
    const message = systemMessage[0]?.toUpperCase() + systemMessage.slice(1)
    return `[Errno ${-cause.errno}] ${message}: ${pythonQuote(cause.path)}`
  }
  return error instanceof Error ? error.message : String(error)
}

export function pythonTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length !== 0
  if (isObject(value)) return Object.keys(value).length !== 0
  return Boolean(value)
}

async function expandUser(file: string): Promise<string> {
  if (!file.startsWith('~')) return file
  const slash = file.search(process.platform === 'win32' ? /[\\/]/ : /\//)
  const user = file.slice(1, slash === -1 ? undefined : slash)
  let home = homedir()
  if (user) {
    const account = userInfo()
    home = account.username === user ? account.homedir : ''
    if (!home && process.platform !== 'win32') {
      const entries = await readFile('/etc/passwd', 'utf8').catch(() => '')
      home = entries.split('\n').find(entry => entry.startsWith(user + ':'))?.split(':')[5] ?? ''
    }
    if (!home) throw new Error('Could not determine home directory.')
  }
  return home + (slash === -1 ? '' : file.slice(slash))
}

function pathParts(file: string): string[] {
  return file.split('/').filter(part => part !== '' && part !== '.')
}

function absentPath(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR', 'ELOOP', 'EBADF'].includes(errorCode(error) ?? '')
}

// Resolve existing symlinks before interpreting subsequent '..' components,
// including when a later component does not exist yet.
async function canonicalWindowsPath(file: string, links = 0): Promise<string> {
  try { return await realpath(file) }
  catch (error) {
    const parent = dirname(file)
    if (errorCode(error) !== 'ENOENT' || file === parent || links > 40) throw error
    const info = await lstat(file).catch(cause => { if (errorCode(cause) !== 'ENOENT') throw cause })
    if (info?.isSymbolicLink()) {
      const target = await readlink(file)
      return canonicalWindowsPath(isAbsolute(target) ? target : join(parent, target), links + 1)
    }
    return join(await canonicalWindowsPath(parent, links), basename(file))
  }
}

async function canonicalPath(file: string): Promise<string> {
  if (process.platform === 'win32') return canonicalWindowsPath(file)
  const parts = pathParts(file)
  if (parts.every(part => part !== '..')) {
    try {
      return await realpath(file)
    } catch (error) {
      if (!absentPath(error) && errorCode(error) !== 'EACCES') throw error
    }
  }

  const visiting = new Set<string>()
  async function resolveParts(parts: string[], parent: string[]): Promise<string[]> {
    let resolved = parent
    for (const part of parts) {
      if (part === '..') {
        resolved.pop()
        continue
      }
      const candidate = '/' + [...resolved, part].join('/')
      const target = await readlink(candidate).catch((error: unknown) => {
        if (absentPath(error) || ['EINVAL', 'EACCES'].includes(errorCode(error) ?? '')) return null
        throw error
      })
      if (target === null) {
        resolved.push(part)
        continue
      }
      if (visiting.has(candidate)) throw new Error(`Symlink loop from ${pythonQuote(candidate)}`)
      visiting.add(candidate)
      try {
        resolved = await resolveParts(pathParts(target), target.startsWith('/') ? [] : [...resolved])
      } finally {
        visiting.delete(candidate)
      }
    }
    return resolved
  }

  return '/' + (await resolveParts(parts, [])).join('/')
}

export async function designPath(filePath: string): Promise<{ requested: string; file: string }> {
  const expanded = await expandUser(filePath)
  if (process.platform === 'win32') {
    if (expanded.includes('\0')) throw new Error('embedded null byte')
    const requested = windowsAbsolutePath(expanded)
    if (requested && extname(expanded).toLowerCase() === '.pen') return { requested, file: await canonicalWindowsPath(requested) }
    throw new Error('Use the absolute path of the requested .pen file.')
  }
  const parts = pathParts(expanded)
  if (!expanded.startsWith('/') || extname(parts.at(-1) ?? '').toLowerCase() !== '.pen') {
    throw new Error('Use the absolute path of the requested .pen file.')
  }
  if (expanded.includes('\0')) throw new Error('embedded null byte')
  // pathlib preserves a double slash at the start of a path for comparison.
  const root = expanded.startsWith('//') && !expanded.startsWith('///') ? '//' : '/'
  const requested = root + parts.join('/')
  return { requested, file: await canonicalPath(requested) }
}

export function revisionOf(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex')
}

function treeNeedsNumberSources(text: string): boolean {
  // The compact tree is the only output where 1 and 1.0 must look different.
  // Ordinary fractional values can be formatted from their parsed number.
  const treeValues = /"(?:id|type|name|width|height|x|y|(?:[a-z]*\\u00[\da-fA-F]{2})+[a-z]*)"\s*:\s*(?:([\[{])|(-?\d+)(\.\d+)?([eE][+-]?\d+)?)/gu
  for (const [, container, integer, fraction, exponent] of text.matchAll(treeValues)) {
    if (container) return true
    const value = Number(`${integer}${fraction ?? ''}${exponent ?? ''}`)
    if (fraction || exponent ? Number.isInteger(value) : !Number.isSafeInteger(value)) return true
  }
  return false
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function parseExactDocument(raw: Buffer) {
  const { data, hasPreciseNumbers, hasDuplicateKeys } = parseExactJson(utf8.decode(raw))
  if (!isObject(data)) throw new Error('a .pen document must be a JSON object')
  return { data, hasPreciseNumbers, hasDuplicateKeys }
}

export function requireUniqueKeys(doc: { hasDuplicateKeys: boolean }): void {
  if (doc.hasDuplicateKeys) throw new Error('This board contains duplicate JSON member names. Resolve the duplicates in the original JSON before editing or duplicating it.')
}

export function parseDocument(raw: Buffer, trackNumberSources = false): SavedDocument {
  const text = utf8.decode(raw)
  const numberSources = trackNumberSources && treeNeedsNumberSources(text)
    ? new WeakMap<object, Map<string, string>>() : undefined
  const data: unknown = numberSources
    ? JSON.parse(text, function (this: object, key: string, value: unknown, context?: { source?: string }) {
      if (typeof value === 'number' && context?.source !== undefined
        && (!Number.isFinite(value) || (Number.isInteger(value)
          && (!Number.isSafeInteger(value) || /[.eE]/u.test(context.source))))) {
        let sources = numberSources.get(this)
        if (!sources) numberSources.set(this, sources = new Map())
        sources.set(key, context.source)
      }
      return value
    })
    : JSON.parse(text)
  if (!isObject(data)) throw new Error('a .pen document must be a JSON object')
  return { data, revision: revisionOf(raw), numberSources }
}

export async function openSavedFile(file: string, noFollow = false) {
  const compareEntry = noFollow && process.platform === 'win32'
  const before = compareEntry ? await lstat(file, { bigint: true }) : undefined
  if (before?.isDirectory()) throw new Error(`[Errno 21] Is a directory: ${pythonQuote(file)}`)
  if (before && !before.isFile()) throw new Error('The requested .pen path is not a regular file.')
  const flags = process.platform === 'win32' ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0)
  const source = await open(file, flags)
  try {
    const info = await source.stat({ bigint: true })
    if (info.isDirectory()) throw new Error(`[Errno 21] Is a directory: ${pythonQuote(file)}`)
    if (!info.isFile()) throw new Error('The requested .pen path is not a regular file.')
    if (before) {
      const after = await lstat(file, { bigint: true })
      if (!after.isFile() || before.dev !== info.dev || before.ino !== info.ino || after.dev !== info.dev || after.ino !== info.ino) {
        throw new Error('The requested .pen file changed while it was being opened.')
      }
    }
    return source
  } catch (error) {
    await source.close()
    throw error
  }
}

export async function loadDocument(file: string, trackNumberSources = false, noFollow = false): Promise<SavedDocument> {
  const source = await openSavedFile(file, noFollow)
  try {
    return parseDocument(await source.readFile(), trackNumberSources)
  } finally {
    await source.close()
  }
}

export function loadReferenceDocument(file: string): Promise<SavedDocument> {
  return loadDocument(file, false, true)
}

export function childNodes(parent: JsonObject): unknown[] {
  return Array.isArray(parent.children) ? parent.children : []
}

export function plainTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(run => {
    if (typeof run === 'string') return run
    return isObject(run) && typeof run.content === 'string' ? run.content : ''
  }).join('')
}

export function* nodePaths(parent: JsonObject, parents: JsonObject[] = []): Generator<JsonObject[]> {
  for (const child of childNodes(parent)) {
    if (!isObject(child)) continue
    const path = [...parents, child]
    yield path
    yield* nodePaths(child, path)
  }
}

export function requireNodePath(data: JsonObject, id: unknown): JsonObject[] {
  if (typeof id !== 'string' || !id) throw new Error('id must be a non-empty string')
  for (const path of nodePaths(data)) {
    if (path.at(-1)?.id === id) return path
  }
  throw new Error(`id not found: ${id}`)
}

export function stripChildren(node: JsonObject): JsonObject {
  const { children: _children, ...properties } = node
  return properties
}

export function nodeIdentity(node: JsonObject) {
  return { id: node.id ?? null, name: node.name ?? null, type: node.type ?? null }
}

export function frameMetadata(node: JsonObject): JsonObject {
  return { id: node.id ?? null, name: node.name ?? null, width: node.width ?? null, height: node.height ?? null }
}

export function historyFolder(file: string): string {
  return join(dirname(file), '.penx-history', basename(file))
}

export function isSnapshot(file: string): boolean {
  const leaf = basename(file)
  const folder = basename(dirname(dirname(file)))
  if (process.platform === 'win32') {
    return folder.toLowerCase() === '.penx-history' && leaf.slice(-4).toLowerCase() === '.pen'
      && revisionPattern.test(leaf.slice(0, -4).toLowerCase())
  }
  return folder === '.penx-history' && leaf.endsWith('.pen') && revisionPattern.test(leaf.slice(0, -4))
}

export async function verifyHistoryDirectory(folder: string, includeBoard: boolean) {
  const windows = process.platform === 'win32'
  const directories = windows && includeBoard ? [dirname(folder), folder] : [includeBoard ? folder : dirname(folder)]
  for (const directory of directories) {
    const resolved = await realpath(directory)
    const matches = windows ? (await lstat(directory)).isDirectory() && resolved.toLowerCase() === directory.toLowerCase() : resolved === directory
    if (!matches) throw new Error('The PenX history directory must be local to this board.')
  }
}

export async function loadSnapshot(file: string, revision: string): Promise<SavedDocument & { file: string }> {
  const snapshot = join(historyFolder(file), revision + '.pen')
  if (process.platform === 'win32') await verifyHistoryDirectory(dirname(snapshot), true)
  else if (await canonicalPath(snapshot) !== snapshot) throw new Error('The original snapshot is unavailable.')
  const doc = await loadReferenceDocument(snapshot)
  if (doc.revision !== revision) throw new Error('The original snapshot does not match its revision.')
  return { ...doc, file: snapshot }
}

function savedAt(ns: bigint): string {
  const absolute = ns < 0n ? -ns : ns
  // Parse the ratio directly to avoid rounding the nanosecond count before division.
  const seconds = Number(`${ns < 0n ? '-' : ''}${absolute / 1_000_000_000n}.${String(absolute % 1_000_000_000n).padStart(9, '0')}`)
  const whole = Math.trunc(seconds)
  const micros = (seconds - whole) * 1_000_000
  const lower = Math.floor(micros)
  const rounded = micros - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(micros)
  const iso = new Date((whole + Math.floor(rounded / 1_000_000)) * 1_000).toISOString().slice(0, -5)
  const fraction = (rounded + 1_000_000) % 1_000_000
  return iso + (fraction ? '.' + String(fraction).padStart(6, '0') : '') + '+00:00'
}

export async function historyInfo(file: string): Promise<JsonObject> {
  const folder = historyFolder(file)
  const source = await openSavedFile(file)
  let revision: string
  let modified: bigint
  try {
    revision = revisionOf(await source.readFile())
    modified = (await source.stat({ bigint: true })).mtimeNs
  } finally {
    await source.close()
  }
  const tracked = await stat(folder).then(info => info.isDirectory(), (error: unknown) => {
    if (absentPath(error)) return false
    throw error
  })
  const versions: { revision: string; savedAt: string; file: string }[] = []
  if (tracked) {
    if (process.platform === 'win32') await verifyHistoryDirectory(folder, true)
    const entries = await readdir(folder).catch((error: unknown) => {
      if (absentPath(error) || errorCode(error) === 'EACCES') return []
      throw error
    })
    for (const entry of entries) {
      const name = process.platform === 'win32' ? entry.toLowerCase() : entry
      const previous = basename(name, '.pen')
      if (!name.endsWith('.pen') || previous === revision || !revisionPattern.test(previous)) continue
      const snapshot = join(folder, entry)
      try {
        const info = await (process.platform === 'win32' ? lstat : stat)(snapshot, { bigint: true })
        if (process.platform === 'win32' && !info.isFile()) continue
        versions.push({ revision: previous, savedAt: savedAt(info.mtimeNs), file: snapshot })
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
      }
    }
    versions.sort((a, b) => {
      if (a.savedAt !== b.savedAt) return a.savedAt < b.savedAt ? 1 : -1
      return a.revision < b.revision ? 1 : -1
    })
  }
  return { file, name: basename(file), tracked, current: { revision, savedAt: savedAt(modified) }, versions }
}
