import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { isSnapshot, pythonQuote } from '../mcp-document'

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function assetDirectory(file: string): string {
  // .penx-history/<board>/<revision>.pen keeps its resources beside the original board.
  return isSnapshot(file) ? resolve(dirname(file), '../..') : dirname(file)
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

export function decodePath(path: string): string {
  // Decode runs of URL bytes independently so a literal percent sign stays valid.
  return path.replace(/(?:%[\da-f]{2})+/gi, run => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'))
}

const imageTypes = {
  'image/png': { ext: 'png', matches: (raw: Buffer) => raw.subarray(0, 8).equals(PNG_SIGNATURE) },
  'image/jpeg': { ext: 'jpg', matches: (raw: Buffer) => raw.subarray(0, 3).toString('hex') === 'ffd8ff' },
  'image/webp': { ext: 'webp', matches: (raw: Buffer) => /^RIFF....WEBP/s.test(raw.subarray(0, 12).toString('latin1')) },
  'image/gif': { ext: 'gif', matches: (raw: Buffer) => /^GIF8[79]a/.test(raw.subarray(0, 6).toString('latin1')) },
  'image/avif': { ext: 'avif', matches: (raw: Buffer) => raw.toString('ascii', 4, 8) === 'ftyp' && /avif|avis/.test(raw.toString('ascii', 8, 40)) },
  'image/svg+xml': { ext: 'svg', matches: (raw: Buffer) => /<svg(?:\s|>)/i.test(raw.subarray(0, 65_536).toString('utf8')) },
}
type ImageType = keyof typeof imageTypes

export type AssetErrorCode =
  | 'empty-url' | 'unsupported-embedded' | 'embedded-mismatch' | 'remote' | 'unsupported-scheme'
  | 'missing-base' | 'remote-file' | 'not-found' | 'unsupported-type' | 'empty-file' | 'content-mismatch'

export class AssetError extends Error {
  constructor(readonly code: AssetErrorCode, message: string) {
    super(message)
    this.name = 'AssetError'
  }
}

export function readImageAsset(url: unknown, baseDir?: string, onResource?: (file: string) => void) {
  const value = String(url ?? '').trim()
  if (!value) throw new AssetError('empty-url', 'image asset URL is empty')
  if (/^data:/i.test(value)) {
    const comma = value.indexOf(',')
    const [mime = '', ...encoding] = value.slice(5, comma).toLowerCase().split(';')
    if (comma < 0 || !Object.hasOwn(imageTypes, mime)) throw new AssetError('unsupported-embedded', 'unsupported embedded image type; use a PNG, JPEG, WebP, GIF, AVIF or SVG data URL')
    const format = imageTypes[mime as ImageType]
    const content = value.slice(comma + 1)
    const raw = encoding.includes('base64') ? Buffer.from(content, 'base64') : Buffer.from(decodeURIComponent(content))
    if (!format.matches(raw)) throw new AssetError('embedded-mismatch', `embedded image content does not match ${mime}`)
    return { raw, mime, ext: format.ext, source: `data:${mime}` }
  }

  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(value)?.[1]?.toLowerCase()
  if (scheme === 'http' || scheme === 'https' || value.startsWith('//')) {
    const host = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#]*)/i.exec(value)?.[1]
      ?.split('@').at(-1)?.match(/^\[([^\]]+)\]|^([^:]+)/)?.slice(1).find(Boolean)?.toLowerCase() || '<host>'
    const origin = scheme ? `${scheme}://${host}` : `//${host}`
    throw new AssetError('remote', `remote image assets are disabled for offline rendering: ${origin}; save the image beside the design and use a relative path`)
  }
  if (scheme && scheme !== 'file') {
    throw new AssetError('unsupported-scheme', `unsupported image asset URL scheme ${pythonQuote(scheme)}: ${pythonQuote(value)}; use a relative path or data URI`)
  }
  const urlPath = value.split(/[?#]/, 1)[0] ?? ''
  let path: string
  if (scheme === 'file') {
    const local = urlPath.slice(5)
    const authority = /^\/\/([^/]*)(.*)$/.exec(local)
    if (authority?.[1] && authority[1] !== 'localhost') {
      throw new AssetError('remote-file', `remote file image asset is not local: ${pythonQuote(value)}`)
    }
    path = decodePath(authority?.[2] ?? local)
  } else {
    if (!baseDir) throw new AssetError('missing-base', `relative image asset ${pythonQuote(value)} requires a design file path`)
    path = resolve(baseDir, decodePath(urlPath))
  }
  onResource?.(path)
  if (!isFile(path)) throw new AssetError('not-found', `local image asset not found: ${pythonQuote(value)} (resolved to ${path})`)
  const extension = extname(path).toLowerCase().slice(1)
  const mime = (Object.keys(imageTypes) as ImageType[]).find(type => imageTypes[type].ext === (extension === 'jpeg' ? 'jpg' : extension))
  if (!mime) throw new AssetError('unsupported-type', `unsupported local image asset type ${pythonQuote(extension)}: ${pythonQuote(value)}; use one of .avif, .gif, .jpeg, .jpg, .png, .svg, .webp`)
  const raw = readFileSync(path)
  if (!raw.length) throw new AssetError('empty-file', `local image asset is empty: ${pythonQuote(value)}`)
  if (!imageTypes[mime].matches(raw)) throw new AssetError('content-mismatch', `local image asset content does not match .${extension}: ${pythonQuote(value)}`)
  return { raw, mime, ext: imageTypes[mime].ext, source: scheme || isAbsolute(urlPath) ? basename(path) : urlPath }
}

export function assetUrl(url: unknown, baseDir?: string, onResource?: (file: string) => void): string {
  const value = String(url ?? '').trim()
  if (value.startsWith('data:')) return value
  const { mime, raw } = readImageAsset(value, baseDir, onResource)
  return `data:${mime};base64,${raw.toString('base64')}`
}

const fonts = new Map<string, string>()

export function fontFace(root: string): string {
  const cached = fonts.get(root)
  if (cached !== undefined) return cached
  let css = ''
  try {
    const data = readFileSync(join(root, 'penlib/fonts/InterDisplay-Regular.woff2')).toString('base64')
    css = `@font-face { font-family: 'InterDisplay'; font-style: normal; font-weight: 100 900; font-display: block; src: url(data:font/woff2;base64,${data}) format('woff2'); }`
  } catch {
    // Use the declared system font stack if the runtime has no bundled font.
  }
  fonts.set(root, css)
  return css
}

export class LucideIcons {
  private readonly cache = new Map<string, string>()
  private readonly directory: string

  constructor(root: string) {
    const installed = join(root, 'clip/node_modules/lucide-static/icons')
    if (statSync(installed, { throwIfNoEntry: false })?.isDirectory()) {
      this.directory = installed
      return
    }
    // The packaged runtime is inside the plugin. In the source checkout the
    // plugin (and its dependencies) lives alongside the runtime directories.
    for (const entry of ['clip/frame_snapshot.mjs', 'dsh-plugin/package.json']) {
      try {
        const manifest = createRequire(join(root, entry)).resolve('lucide-static/package.json')
        this.directory = join(dirname(manifest), 'icons')
        return
      } catch { /* Try the other runtime layout. */ }
    }
    this.directory = join(root, 'lucide/package/icons')
  }

  get(name: string): string | undefined {
    const cached = this.cache.get(name)
    if (cached !== undefined) return cached
    if (!/^[\w-]+$/.test(name)) return undefined
    const normalized = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
    const file = join(this.directory, `${normalized}.svg`)
    if (!isFile(file)) return undefined
    const inner = /<svg[^>]*>(.*?)<\/svg>/s.exec(readFileSync(file, 'utf8'))?.[1] ?? ''
    this.cache.set(name, inner)
    return inner
  }
}
