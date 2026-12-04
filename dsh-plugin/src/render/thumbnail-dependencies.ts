import { createHash, randomUUID } from 'node:crypto'
import { statSync, type BigIntStats } from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isObject, revisionPattern } from '../mcp-document'

export const RENDER_VERSION = 4

export interface DependencyState {
  paths: string[]
  fingerprint: string
}

interface Manifest extends DependencyState {
  board: string
  revision: string
}

function stamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(value => value.toString(16)).join('-')
}

function fingerprint(entries: [string, string][]): DependencyState {
  // Stable across both a new worker and a change in traversal order.
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const hash = entries.length ? createHash('sha256').update(JSON.stringify(entries)).digest('hex') : ''
  return { paths: entries.map(([path]) => path), fingerprint: hash }
}

export class ObservedResources {
  private readonly stamps = new Map<string, string>()

  readonly observe = (path: string) => {
    if (this.stamps.has(path)) return
    try { this.stamps.set(path, stamp(statSync(path, { bigint: true }))) }
    catch { this.stamps.set(path, 'missing') }
  }

  state(): DependencyState { return fingerprint([...this.stamps]) }
}

async function currentResources(paths: string[]) {
  const entries: [string, string][] = []
  // Limit open filesystem requests for boards with many local assets.
  for (const path of paths) {
    const info = await stat(path, { bigint: true }).catch(() => null)
    entries.push([path, info ? stamp(info) : 'missing'])
  }
  return fingerprint(entries)
}

function manifestPath(directory: string, file: string) {
  return join(directory, `${createHash('sha256').update(file).digest('hex')}.deps.json`)
}

async function manifestFor(directory: string, file: string, board: string): Promise<Manifest | undefined> {
  try {
    const record: unknown = JSON.parse(await readFile(manifestPath(directory, file), 'utf8'))
    if (isObject(record) && record.board === board && typeof record.revision === 'string' && revisionPattern.test(record.revision)
      && typeof record.fingerprint === 'string' && Array.isArray(record.paths) && record.paths.every(path => typeof path === 'string')) {
      return { board, revision: record.revision, paths: record.paths, fingerprint: record.fingerprint }
    }
  } catch { /* First thumbnail, changed board, or unreadable cache. */ }
}

export async function saveManifest(directory: string, file: string, record: Manifest) {
  const destination = manifestPath(directory, file)
  const staged = join(directory, `.deps-${randomUUID()}`)
  try {
    await writeFile(staged, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    await rename(staged, destination)
  } finally { await rm(staged, { force: true }) }
}

function boardStamp(info: BigIntStats) { return `${RENDER_VERSION}-${stamp(info)}` }

export async function thumbnailState(directory: string, file: string, info: BigIntStats) {
  const board = boardStamp(info)
  const manifest = await manifestFor(directory, file, board)
  const resources = await currentResources(manifest?.paths ?? [])
  const version = resources.fingerprint ? `${board}-${resources.fingerprint}` : board
  return { board, version, resources, manifest }
}

export async function previewVersion(directory: string, file: string, info: BigIntStats): Promise<string> {
  return (await thumbnailState(directory, file, info)).version
}

export async function stillCurrent(file: string, board: string, resources: DependencyState) {
  const info = await stat(file, { bigint: true }).catch(() => null)
  if (!info?.isFile()) return 'unavailable'
  if (boardStamp(info) !== board || (await currentResources(resources.paths)).fingerprint !== resources.fingerprint) return 'changed'
  return 'yes'
}
