import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Browser, BrowserContext } from 'playwright-core'
import { findChrome, pngSize } from '../render/browser'

export const SVG_PREVIEW_INPUT_LIMIT = 4 * 1024 * 1024
const OUTPUT_LIMIT = 16 * 1024 * 1024
const CACHE_LIMIT = 24 * 1024 * 1024
const CACHE_COUNT = 128
const CACHE_TTL = 120_000
const MAX_DIMENSION = 2048
const MAX_CONCURRENT = 2
const MAX_QUEUED = 12
const RENDER_TIMEOUT = 5000
const BROWSER_IDLE_TIMEOUT = 10_000
const expired = Symbol('svg preview timed out')

const cache = new Map<string, { png: Buffer; expires: number }>()
const pending = new Map<string, { source: Buffer; resolve: (png: Buffer | undefined) => void; result: Promise<Buffer | undefined> }>()
const waiting: string[] = []
let cacheBytes = 0
let active = 0
let browserPromise: Promise<Browser | undefined> | undefined
let idle: NodeJS.Timeout | undefined

function dropCache(key: string) {
  cacheBytes -= cache.get(key)!.png.length
  cache.delete(key)
}

function keepPreview(key: string, png: Buffer) {
  const now = Date.now()
  for (const [cachedKey, item] of cache) {
    if (item.expires <= now || cacheBytes + png.length > CACHE_LIMIT || cache.size >= CACHE_COUNT) dropCache(cachedKey)
  }
  cache.set(key, { png, expires: now + CACHE_TTL })
  cacheBytes += png.length
}

async function launchBrowser(): Promise<Browser | undefined> {
  const executablePath = await findChrome()
  if (!executablePath) return
  const { chromium } = await import('playwright-core')
  return chromium.launch({ executablePath, headless: true, timeout: RENDER_TIMEOUT,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] })
}

function releaseBrowser(instance = browserPromise) {
  if (browserPromise === instance) browserPromise = undefined
  void instance?.then(browser => browser?.close()).catch(() => {})
}

function getBrowser() {
  clearTimeout(idle)
  if (browserPromise) return browserPromise
  const instance = launchBrowser()
  browserPromise = instance
  void instance.then(browser => {
    browser?.on('disconnected', () => {
      if (browserPromise === instance) browserPromise = undefined
    })
  }, () => {
    if (browserPromise === instance) browserPromise = undefined
  })
  return instance
}

async function renderSvg(source: Buffer): Promise<Buffer | undefined> {
  const instance = getBrowser()
  const browser = await instance
  if (!browser) return
  const timeout = new AbortController()
  let context: BrowserContext | undefined
  let failed = false
  try {
    const result = await Promise.race([
      delay<typeof expired>(RENDER_TIMEOUT, expired, { signal: timeout.signal }),
      (async () => {
        context = await browser.newContext({ offline: true, javaScriptEnabled: false, serviceWorkers: 'block' })
        await context.route('**/*', route => route.abort())
        const page = await context.newPage()
        await page.setContent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">')
        const dataUrl = await page.evaluate(async ({ svg, maxDimension }) => {
          // SVG loaded as an image has no scripts, navigation or external resources.
          const image = new Image()
          image.src = `data:image/svg+xml;base64,${svg}`
          await image.decode()
          const { naturalWidth: width, naturalHeight: height } = image
          if (width <= 0 || height <= 0) return
          const scale = Math.min(3, maxDimension / Math.max(width, height))
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.floor(width * scale))
          canvas.height = Math.max(1, Math.floor(height * scale))
          const context = canvas.getContext('2d')
          if (!context) return
          context.drawImage(image, 0, 0, canvas.width, canvas.height)
          return canvas.toDataURL('image/png')
        }, { svg: source.toString('base64'), maxDimension: MAX_DIMENSION })
        const prefix = 'data:image/png;base64,'
        if (!dataUrl?.startsWith(prefix) || dataUrl.length - prefix.length > 4 * Math.ceil(OUTPUT_LIMIT / 3)) return
        const png = Buffer.from(dataUrl.slice(prefix.length), 'base64')
        const [width, height] = pngSize(png)
        if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION && png.length <= OUTPUT_LIMIT) return png
      })(),
    ])
    if (result !== expired) return result
    failed = true
    releaseBrowser(instance)
  } finally {
    timeout.abort()
    if (!failed) await context?.close().catch(() => {})
  }
}

function startPreview(key: string) {
  const job = pending.get(key)!
  active++
  void renderSvg(job.source).catch(() => undefined).then(png => {
    if (png) keepPreview(key, png)
    job.resolve(png)
    pending.delete(key)
    active--
    const next = waiting.shift()
    if (next !== undefined) startPreview(next)
    else if (active === 0) idle = setTimeout(() => releaseBrowser(), BROWSER_IDLE_TIMEOUT).unref()
  })
}

export async function svgPreview(source: Buffer): Promise<Buffer | undefined> {
  if (source.length > SVG_PREVIEW_INPUT_LIMIT) return
  const key = createHash('sha256').update(source).digest('hex')
  const cached = cache.get(key)
  if (cached && cached.expires > Date.now()) return cached.png
  if (cached) dropCache(key)
  const existing = pending.get(key)
  if (existing) return existing.result
  if (waiting.length >= MAX_QUEUED) return
  let resolve!: (png: Buffer | undefined) => void
  const result = new Promise<Buffer | undefined>(complete => { resolve = complete })
  pending.set(key, { source, resolve, result })
  if (active < MAX_CONCURRENT) startPreview(key)
  else waiting.push(key)
  return result
}
