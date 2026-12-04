import { isObject, type JsonObject } from '../mcp-document'
import type { BundleAssets } from './html/portable'

export interface BundledFont {
  family: string
  style: string
  weight: string
  display: string
  path: string
  bytes: number
  unicodeRange?: string
}

export interface FontBundle {
  faces: BundledFont[]
  warnings: string[]
}

// Google Fonts serves woff2 with unicode-range subsets only to browsers that advertise support.
const agent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const timeout = 15_000
const safeValue = /^[a-z0-9 ,%#+.-]+$/iu
const fontHost = 'https://fonts.gstatic.com/'
const stylesheetCache = new Map<string, Promise<string>>()
const fontCache = new Map<string, Promise<Buffer>>()

function deadline(signal?: AbortSignal) {
  const timer = AbortSignal.timeout(timeout)
  if (!signal) return timer
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timer]) : signal
}

function reason(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/gu, ' ').slice(0, 160)
}

async function download(url: string, signal: AbortSignal | undefined, read: (response: Response) => Promise<string | Buffer>) {
  const response = await fetch(url, { headers: { 'user-agent': agent }, signal: deadline(signal), redirect: 'follow' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await read(response)
}

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>) {
  const pending = cache.get(key)
  if (pending) return pending
  const next = load().catch(error => { cache.delete(key); throw error })
  cache.set(key, next)
  return next
}

interface Face {
  family: string
  style: string
  weight: string
  display: string
  url: string
  range?: string
}

function parseFaces(css: string): Face[] {
  const faces: Face[] = []
  for (const block of css.matchAll(/@font-face\s*\{([^}]*)\}/giu)) {
    const declarations = new Map<string, string>()
    for (const part of block[1]!.split(';')) {
      const index = part.indexOf(':')
      if (index > 0) declarations.set(part.slice(0, index).trim().toLowerCase(), part.slice(index + 1).trim())
    }
    const url = /url\(\s*(["']?)(.*?)\1\s*\)/iu.exec(declarations.get('src') ?? '')?.[2]
    if (!url || !url.startsWith(fontHost) || !/\.woff2(?:[?#]|$)/u.test(url)) continue
    const family = (declarations.get('font-family') ?? '').replace(/^["']|["']$/gu, '')
    const style = declarations.get('font-style') ?? 'normal'
    const weight = declarations.get('font-weight') ?? '400'
    const display = declarations.get('font-display') ?? 'swap'
    const range = declarations.get('unicode-range')
    if (!family || ![style, weight, display, ...(range ? [range] : [])].every(value => safeValue.test(value))) continue
    faces.push({ family, style, weight, display, url, ...(range && { range }) })
  }
  return faces
}

function spans(value: string) {
  const result: [number, number][] = []
  for (const token of value.matchAll(/U\+([0-9a-f?]+)(?:-([0-9a-f]+))?/giu)) {
    const start = Number.parseInt(token[1]!.replace(/\?/gu, '0'), 16)
    const end = token[2] ? Number.parseInt(token[2], 16) : Number.parseInt(token[1]!.replace(/\?/gu, 'F'), 16)
    if (Number.isFinite(start) && Number.isFinite(end)) result.push([start, end])
  }
  return result
}

// Google splits large families into many subsets. Keep only the ones that can
// render the exported text so a CJK design does not carry every glyph file.
function covers(range: string | undefined, points: ReadonlySet<number>) {
  if (!range) return true
  const list = spans(range)
  if (!list.length) return true
  for (const [start, end] of list) for (const point of points) if (point >= start && point <= end) return true
  return false
}

export function selectionText(root: JsonObject): string {
  const parts: string[] = []
  const visit = (node: unknown) => {
    if (Array.isArray(node)) { for (const item of node) visit(item); return }
    if (!isObject(node)) return
    if (typeof node.content === 'string') parts.push(node.content)
    if (typeof node.placeholder === 'string') parts.push(node.placeholder)
    for (const value of Object.values(node)) if (typeof value === 'object' && value !== null) visit(value)
  }
  visit(root)
  return parts.join('\n')
}

/** Download the web fonts Pen asked for and keep them beside the exported assets. */
export async function bundleWebFonts(links: readonly string[], families: readonly string[], text: string, assets: BundleAssets,
  signal?: AbortSignal): Promise<FontBundle> {
  const warnings: string[] = []
  const faces: BundledFont[] = []
  const seen = new Set<string>()
  const wanted = new Set(families.map(family => family.toLowerCase()))
  const points = new Set([...text].map(char => char.codePointAt(0)!))
  const bundled = new Set<string>()
  for (const link of links) {
    let css: string
    try {
      css = await cached(stylesheetCache, link, () => download(link, signal, response => response.text()) as Promise<string>)
    } catch (error) {
      warnings.push(`Could not download the web font stylesheet ${link}. The fragment keeps its local font stack. ${reason(error)}`)
      continue
    }
    for (const face of parseFaces(css)) {
      if (wanted.size && !wanted.has(face.family.toLowerCase())) continue
      if (!covers(face.range, points)) continue
      const key = `${face.family}|${face.style}|${face.weight}|${face.range ?? ''}`
      if (seen.has(key)) continue
      let raw: Buffer
      try {
        raw = await cached(fontCache, face.url, () => download(face.url, signal, async response => Buffer.from(await response.arrayBuffer())) as Promise<Buffer>)
      } catch (error) {
        warnings.push(`Could not download the web font ${face.family}. The fragment keeps its local font stack. ${reason(error)}`)
        continue
      }
      if (!raw.length) {
        warnings.push(`The downloaded web font ${face.family} was empty. The fragment keeps its local font stack.`)
        continue
      }
      seen.add(key)
      bundled.add(face.family.toLowerCase())
      faces.push({ family: face.family, style: face.style, weight: face.weight, display: face.display,
        path: assets.font(raw, face.family), bytes: raw.length, ...(face.range && { unicodeRange: face.range }) })
    }
  }
  for (const family of families) {
    if (!bundled.has(family.toLowerCase())) {
      warnings.push(`Pen requested the web font ${family}. The export could not bundle it, so the fragment uses its local font stack.`)
    }
  }
  return { faces, warnings }
}

export function fontFaceCss(faces: readonly BundledFont[]) {
  return faces.map(face => `@font-face { font-family: ${JSON.stringify(face.family)}; font-style: ${face.style}; `
    + `font-weight: ${face.weight}; font-display: ${face.display}; src: url('${face.path}') format('woff2');`
    + `${face.unicodeRange ? ` unicode-range: ${face.unicodeRange};` : ''} }`).join('\n')
}
