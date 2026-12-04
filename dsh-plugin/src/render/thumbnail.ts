import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { openSavedFile, parseDocument } from '../mcp-document'
import { PNG_SIGNATURE } from './assets'
import { browserHelper, findChrome, pngSize } from './browser'
import { renderHtml, round } from './html'
import { ObservedResources, RENDER_VERSION, saveManifest, stillCurrent, thumbnailState, type DependencyState } from './thumbnail-dependencies'

export { previewVersion } from './thumbnail-dependencies'

const WIDTH = 256
const HEIGHT = 166
const BACKGROUND = '#F5F6F8'
const CACHE_LIMIT = 64 * 1024 * 1024

interface Entry {
  file: string
  version: string
}

type ReadyThumbnail = { state: 'ready'; version: string; revision: string; image: string; key: string }
type ThumbnailResult = ReadyThumbnail | { state: 'changed' | 'unavailable' }

type Pending = {
  key: string
  revision: string
  html: string
  items: ThumbnailItem[]
}

interface ThumbnailItem {
  entry: Entry
  index: number
  board: string
  resources: DependencyState
}

const unavailable = { state: 'unavailable' } as const

function digest(source: Buffer | string): string {
  return createHash('sha256').update(source).digest('hex')
}

async function readCache(file: string): Promise<Buffer | undefined> {
  try {
    const image = await readFile(file)
    if (!image.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined
    const now = new Date()
    await utimes(file, now, now)
    return image
  } catch {
    return undefined
  }
}

async function withCacheLock<T>(path: string, use: () => Promise<T>): Promise<T> {
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(path)
  const deadline = performance.now() + 100_000
  try {
    database.exec('PRAGMA busy_timeout=0')
    for (;;) {
      try {
        database.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || performance.now() >= deadline) throw error
        await setTimeout(25)
      }
    }
    return await use()
  } finally {
    database.close()
  }
}

async function publishCache(directory: string, file: string, image: Buffer) {
  if (image.length > CACHE_LIMIT) return
  const workspace = await mkdtemp(join(directory, '.render-'))
  try {
    const staged = join(workspace, 'thumbnail.png')
    await writeFile(staged, image)
    await withCacheLock(join(directory, '.publish.sqlite'), async () => {
      let total = image.length
      const entries: { mtime: bigint; length: number; path: string }[] = []
      for (const name of await readdir(directory)) {
        if (!name.endsWith('.png')) continue
        const path = join(directory, name)
        if (path === file) continue
        const info = await stat(path, { bigint: true }).catch(() => undefined)
        if (!info?.isFile()) continue
        const length = Number(info.size)
        entries.push({ mtime: info.mtimeNs, length, path })
        total += length
      }
      entries.sort((a, b) => a.mtime < b.mtime ? -1 : a.mtime > b.mtime ? 1 : a.path.localeCompare(b.path))
      for (const entry of entries) {
        if (total <= CACHE_LIMIT) break
        await unlink(entry.path)
        total -= entry.length
      }
      await rename(staged, file)
    })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

function thumbnailHtml(root: string, source: Buffer, file: string, onResource: (path: string) => void): string {
  const { data } = parseDocument(source)
  const { html, size: [stageWidth, stageHeight] } = renderHtml(root, data, file, { bg: BACKGROUND, onResource })
  const visibleHeight = Math.min(stageHeight, round(stageWidth * 1.25))
  const scale = Math.min((WIDTH - 12) / stageWidth, (HEIGHT - 12) / visibleHeight)
  const x = (WIDTH - stageWidth * scale) / 2
  const y = (HEIGHT - visibleHeight * scale) / 2
  const css = `#stage{margin:0;transform-origin:top left;transform:translate(${x}px,${y}px) scale(${scale});clip-path:inset(0 0 ${stageHeight - visibleHeight}px 0);}`
  return html.replace('</head>', `<style>${css}</style></head>`).replace('data-autocrop="true"', 'data-autocrop="false"')
}

async function lockStripes<T>(directory: string, stripes: string[], use: () => Promise<T>): Promise<T> {
  const [stripe, ...remaining] = stripes
  if (!stripe) return use()
  return withCacheLock(join(directory, `${stripe}.sqlite`), () => lockStripes(directory, remaining, use))
}

function imageKey(revision: string, resources: DependencyState) {
  const suffix = resources.fingerprint ? `-${resources.fingerprint}` : ''
  return `${revision}-r${RENDER_VERSION}-${WIDTH}x${HEIGHT}${suffix}`
}

export async function cachedThumbnails(root: string, entries: Entry[], directory: string,
  onReady?: (index: number, result: ReadyThumbnail) => void): Promise<ThumbnailResult[]> {
  const results: ThumbnailResult[] = entries.map(() => unavailable)
  const misses = new Map<string, Pending>()
  async function finish(key: string, revision: string, png: Buffer, items: ThumbnailItem[]): Promise<boolean> {
    const image = png.toString('base64')
    let ready = false
    for (const { entry, index, board, resources } of items) {
      const state = await stillCurrent(entry.file, board, resources)
      if (state === 'yes') {
        const result = { state: 'ready', version: entry.version, revision, image, key } as const
        results[index] = result
        onReady?.(index, result)
        ready = true
      } else {
        results[index] = { state }
      }
    }
    return ready
  }

  for (const [index, entry] of entries.entries()) {
    try {
      const info = await stat(entry.file, { bigint: true })
      if (!info.isFile()) continue
      const state = await thumbnailState(directory, entry.file, info)
      if (state.version !== entry.version) {
        results[index] = { state: 'changed' }
        continue
      }
      if (state.manifest && state.manifest.fingerprint === state.resources.fingerprint) {
        const key = imageKey(state.manifest.revision, state.resources)
        const image = await readCache(join(directory, `${key}.png`))
        if (image) {
          await finish(key, state.manifest.revision, image, [{ entry, index, board: state.board, resources: state.resources }])
          continue
        }
      }
      const file = await openSavedFile(entry.file)
      const source = await file.readFile().finally(() => file.close())
      const revision = digest(source)
      const observed = new ObservedResources()
      let html: string | undefined
      try { html = thumbnailHtml(root, source, entry.file, observed.observe) }
      catch { /* Track missing resources too, so creating them refreshes Home. */ }
      const resources = observed.state()
      const current = await stillCurrent(entry.file, state.board, resources)
      if (current !== 'yes') {
        results[index] = { state: current }
        continue
      }
      if (html === undefined && !resources.paths.length) continue
      await mkdir(directory, { mode: 0o700, recursive: true })
      await saveManifest(directory, entry.file, { board: state.board, revision, ...resources })
      if (html === undefined) continue
      const key = imageKey(revision, resources)
      const item = { entry, index, board: state.board, resources }
      const existing = misses.get(key)
      if (existing) existing.items.push(item)
      else misses.set(key, { key, revision, html, items: [item] })
    } catch {
      results[index] = unavailable
    }
  }
  if (!misses.size) return results

  try {
    const stripes = [...new Set([...misses.keys()].map(key => key.slice(0, 2)))].sort()
    await lockStripes(directory, stripes, async () => {
      const captures: { job: Pending; path: string }[] = []
      for (const job of misses.values()) {
        const path = join(directory, `${job.key}.png`)
        const cached = await readCache(path)
        if (cached) {
          await finish(job.key, job.revision, cached, job.items)
          continue
        }
        captures.push({ job, path })
      }
      if (!captures.length) return
      const chrome = await findChrome()
      if (!chrome) return
      const browser = await browserHelper(root)
      const publishable = new Set<number>()
      const complete = async (image: Buffer, index: number) => {
        if (publishable.has(index)) return
        const { job } = captures[index]!
        pngSize(image)
        if (await finish(job.key, job.revision, image, job.items)) publishable.add(index)
      }
      const images = await browser.captureThumbnails(chrome, captures.map(({ job }) => job.html), WIDTH, HEIGHT,
        onReady && (async (image, index) => { await complete(image, index).catch(() => {}) }))
      for (const [index, { path }] of captures.entries()) {
        const image = images[index]
        if (!image) continue
        try {
          await complete(image, index)
          if (publishable.has(index)) await publishCache(directory, path, image)
        } catch {
          // The result remains available even if it could not be cached.
        }
      }
    })
  } catch {
    // Thumbnails with unreadable files, cache directories, or browsers stay unavailable.
  }
  return results
}

export async function cachedThumbnail(root: string, entry: Entry, directory: string): Promise<ThumbnailResult> {
  return (await cachedThumbnails(root, [entry], directory))[0]!
}

export async function stylePreview(root: string, path?: string): Promise<{ state: 'ready'; image: string } | { state: 'unavailable' }> {
  if (!path) return { state: 'unavailable' }
  const chrome = await findChrome()
  if (!chrome) return unavailable
  const browser = await browserHelper(root)
  const preview = await browser.convertPreview(chrome, path)
  return { state: 'ready', image: preview.toString('base64') }
}
