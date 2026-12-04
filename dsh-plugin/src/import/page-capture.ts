import { isObject, openSavedFile, type JsonObject } from '../mcp-document'
import { parseWebpageUrl } from './index'

const MiB = 1024 * 1024
const maxFile = 64 * MiB
const maxAsset = 16 * MiB
const formats: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
  'image/bmp': 'bmp', 'image/avif': 'avif', 'image/x-icon': 'ico',
  'font/ttf': 'ttf', 'font/otf': 'otf', 'font/woff': 'woff', 'font/woff2': 'woff2',
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid page capture. ${message}`)
}

function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit
}

function number(value: unknown, limit = 1_000_000): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit
}

export function pageIdentity(value: unknown): string {
  const url = text(value, 8192) && parseWebpageUrl(value)
  check(url, 'A credential-free HTTP(S) page identity is required.')
  return url.origin + url.pathname
}

const svgTags = new Set('svg g defs path rect circle ellipse polygon polyline line linearGradient radialGradient stop clipPath'.split(' '))
const svgAttrs = new Set(('viewBox preserveAspectRatio x y x1 y1 x2 y2 width height rx ry cx cy r fx fy offset d points transform '
  + 'gradientUnits gradientTransform id opacity fill-opacity stroke-opacity fill-rule clip-rule stroke-width stroke-linecap '
  + 'stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset stop-opacity vector-effect').split(' '))
const paintAttrs = new Set(['fill', 'stroke', 'color', 'stop-color', 'clip-path'])

// Accept a static SVG subset. Consume all markup and attribute values before releasing it to Pencil or saving the bytes.
function inertSvg(value: string): boolean {
  if (value.length > 2 * MiB) return false
  const markup = value.trim(), stack: string[] = []
  const tag = /<(\/?)([A-Za-z]+)\b/gy, attr = /\s+([A-Za-z][-\w]*)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/gy, end = /\s*(\/?)>\s*/gy
  let pos = 0, count = 0
  while (pos < markup.length) {
    tag.lastIndex = pos
    const match = tag.exec(markup)
    if (!match || !svgTags.has(match[2]!) || ++count > 40_000) return false
    const name = match[2]!, closing = !!match[1]
    if (!pos && (name !== 'svg' || closing)) return false
    if (closing && stack.pop() !== name) return false
    pos = tag.lastIndex
    const seen = new Set<string>()
    if (!closing) for (;;) {
      attr.lastIndex = pos
      const item = attr.exec(markup)
      if (!item) break
      const key = item[1]!, val = item[2] ?? item[3]!
      if (seen.has(key)) return false
      seen.add(key)
      if (key === 'xmlns') { if (name !== 'svg' || val !== 'http://www.w3.org/2000/svg') return false }
      else if (paintAttrs.has(key)) {
        if (!/^(?:[\w-]+|#[0-9a-f]{3,8}|(?:rgba?|hsla?)\([\d.% ,/+\-]+\)|url\(#[\w-]+\))$/iu.test(val)) return false
      } else if (!svgAttrs.has(key) || !/^[\w\s.,%()+-]*$/u.test(val)) return false
      pos = attr.lastIndex
    }
    end.lastIndex = pos
    const close = end.exec(markup)
    if (!close || (closing && close[1])) return false
    if (!closing && !close[1]) stack.push(name)
    if (stack.length > 128) return false
    pos = end.lastIndex
    if (!stack.length) return pos === markup.length
  }
  return false
}

function recognizable(raw: Buffer, ext: string): boolean {
  const hex = raw.subarray(0, 12).toString('hex')
  const tag = raw.subarray(0, 12).toString('latin1')
  switch (ext) {
    case 'png': return hex.startsWith('89504e470d0a1a0a0000000d') && raw.length >= 24 && raw.toString('ascii', 12, 16) === 'IHDR'
      && raw.readUInt32BE(16) * raw.readUInt32BE(20) > 0 && raw.readUInt32BE(16) * raw.readUInt32BE(20) <= 64_000_000
    case 'jpg': return hex.startsWith('ffd8ff')
    case 'gif': return /^GIF8[79]a/u.test(tag)
    case 'webp': return /^RIFF....WEBP/su.test(tag)
    case 'bmp': return tag.startsWith('BM')
    case 'avif': return raw.toString('ascii', 4, 8) === 'ftyp'
    case 'ico': return hex.startsWith('00000100')
    case 'svg': return inertSvg(raw.toString('utf8'))
    case 'woff': return tag.startsWith('wOFF')
    case 'woff2': return tag.startsWith('wOF2')
    case 'otf': return tag.startsWith('OTTO')
    case 'ttf': return hex.startsWith('00010000') || tag.startsWith('true')
    default: return false
  }
}

function base64Bytes(value: unknown): Buffer {
  check(text(value, Math.ceil(maxAsset / 3) * 4) && value.length > 0 && value.length % 4 === 0, 'Invalid asset length.')
  const raw = Buffer.from(value, 'base64')
  check(raw.length > 0 && raw.length <= maxAsset && raw.toString('base64') === value, 'Invalid asset encoding.')
  return raw
}

function assetKey(value: unknown): string {
  const url = text(value, 8192) && parseWebpageUrl(value)
  check(url, 'Invalid asset URL.')
  const leaf = decodeURIComponent(url.pathname.split('/').at(-1)!)
  check(!/[\\/:\p{Cc}]/u.test(leaf) && leaf !== '.' && leaf !== '..' && !leaf.toLowerCase().endsWith('.pen'), 'Unsafe asset filename.')
  return url.href
}

function box(value: unknown, keys: string[]): JsonObject {
  check(isObject(value) && keys.every(key => number(value[key])), 'Invalid or oversized geometry.')
  return Object.fromEntries(keys.map(key => [key, value[key]]))
}

function rebuildProgress(node: JsonObject, style: Record<string, string>, state: unknown, warnings: Set<string>) {
  if (state === undefined) { warnings.add('The source did not record the native progress value.'); return }
  check(isObject(state) && typeof state.max === 'number' && Number.isFinite(state.max) && state.max > 0
    && (state.value === null || (typeof state.value === 'number' && Number.isFinite(state.value) && state.value >= 0 && state.value <= state.max)), 'Invalid progress value or maximum.')
  // Pencil has no native progress drawable. Two painted boxes retain its proportion.
  node.tag = 'div'
  node.children = []
  style.backgroundColor = '#e5e5e5'
  if (!style.position || style.position === 'static') style.position = 'relative'
  if (state.value === null) { warnings.add('An indeterminate native progress animation was represented by its track.'); return }
  warnings.add('Native progress values were reconstructed with an approximate appearance.')
  if (!state.value) return
  const fill = { ...(node.rect as { x: number; y: number; w: number; h: number }) }
  const vertical = /^(?:vertical|sideways)-/u.test(style.writingMode ?? '')
  const length = vertical ? 'h' : 'w', start = vertical ? 'y' : 'x'
  const filled = fill[length] * (state.value / state.max)
  if (style.direction === 'rtl') fill[start] += fill[length] - filled
  fill[length] = filled
  node.children = [{ tag: 'div', rect: fill, style: { position: 'absolute', backgroundColor: style.accentColor || '#0075ff' }, children: [] }]
}

interface Asset { url: string; base64: string; contentType: string; name: string }

export async function readCapture(file: string, portable = false) {
  return prepareCapture(await readCaptureEnvelope(file), portable)
}

export async function readCaptureEnvelope(file: string): Promise<unknown> {
  const source = await openSavedFile(file, true)
  let value: unknown
  try {
    const { size } = await source.stat()
    check(size > 0 && size <= maxFile, 'File exceeds the 64 MiB limit or is empty.')
    const raw = Buffer.allocUnsafe(size)
    for (let pos = 0; pos < size;) {
      const { bytesRead } = await source.read(raw, pos, size - pos, pos)
      check(bytesRead, 'Capture changed while reading.')
      pos += bytesRead
    }
    check((await source.stat()).size === size, 'Capture changed while reading.')
    // Bound JSON container allocations before parsing, including surplus fields an exporter did not generate.
    let depth = 0, items = 0, quoted = false
    for (let i = 0; i < raw.length; i++) {
      const char = raw[i]
      if (quoted && char === 92) { i++; continue }
      if (char === 34) { quoted = !quoted; continue }
      if (quoted) continue
      if (char === 91 || char === 123) { depth++; items++ }
      else if (char === 93 || char === 125) depth--
      else if (char === 44) items++
      check(depth <= 272 && items <= 2_000_000, 'JSON exceeds the nesting or item limit.')
    }
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) }
    catch { throw new Error('Invalid page capture. Expected a UTF-8 JSON document.') }
  } finally { await source.close() }
  return value
}

// Rebuild just the clipboard fields consumed by the converter. Every extracted asset receives a generated basename.
export function prepareCapture(value: unknown, portable = false) {
  check(isObject(value) && value.format === 'penx-page-capture' && value.version === 1, 'Expected a penx-page-capture v1 envelope.')
  const url = pageIdentity(value.url)
  check(text(value.title, 1024) && Array.isArray(value.warnings) && value.warnings.length <= 100
    && value.warnings.every(warning => text(warning, 1024)), 'Invalid title or warnings.')
  const warnings = new Set<string>(value.warnings)
  const input = value.payload
  check(isObject(input) && input.version === 1 && isObject(input.snapshot), 'Expected a version 1 clipboard payload.')
  const snap = input.snapshot
  const portableCapture = portable || snap.captureEngine === 'portable-dom'
  check(pageIdentity(snap.url) === url, 'Envelope and snapshot page identities disagree.')
  const foregroundText: (string | null)[] | null = snap.textVisibility === 'hit-test-v1' ? [] : null
  const viewport = box(snap.viewport, ['w', 'h'])
  check(Number(viewport.w) > 0 && Number(viewport.h) > 0 && Number(viewport.w) <= 16384 && Number(viewport.h) <= 16384
    && number(snap.dpr, 16) && snap.dpr > 0, 'Invalid viewport or device pixel ratio.')
  check(Array.isArray(input.images) && Array.isArray(input.fonts) && input.images.length + input.fonts.length <= 1024, 'Too many or invalid assets.')
  const images: Asset[] = [], fonts: Asset[] = []
  const keys = new Map<string, Asset | null>()
  let bytes = 0
  function register(key: string, kind: 'image' | 'font', mime: string, raw: Buffer) {
    const ext = formats[mime]
    check(ext && mime.startsWith(`${kind}/`), 'Unsupported asset format.')
    bytes += raw.length
    check(bytes <= 48 * MiB && keys.size < 1024 && !keys.has(key), 'Duplicate or oversized assets.')
    if (!recognizable(raw, ext)) {
      warnings.add(`Some ${kind} assets had unsupported content and were omitted.`)
      keys.set(key, null)
      return
    }
    const name = `${kind}-${keys.size + 1}`
    const asset = { url: `https://penx-assets.invalid/${name}.${ext}`, base64: raw.toString('base64'), contentType: mime, name }
    keys.set(key, asset)
    const list = kind === 'image' ? images : fonts
    list.push(asset)
  }
  for (const [kind, list] of [['image', input.images], ['font', input.fonts]] as const) {
    for (const asset of list) {
      check(isObject(asset) && text(asset.contentType, 100), 'Invalid asset record.')
      check(asset.name === undefined || (text(asset.name, 200) && !/[\\/:\p{Cc}]/u.test(asset.name) && !asset.name.startsWith('.')), 'Unsafe asset name.')
      register(assetKey(asset.url), kind, asset.contentType, base64Bytes(asset.base64))
    }
  }
  function reference(value: string, kind: 'image' | 'font'): string | undefined {
    let key = value
    if (value.startsWith('data:')) {
      if (!keys.has(key)) {
        const comma = key.indexOf(',')
        const header = comma >= 0 && /^data:([\w+/-]+)(?:;charset=[\w-]+)?(;base64)?$/iu.exec(key.slice(0, comma))
        if (header && Object.hasOwn(formats, header[1]!) && header[1]!.startsWith(kind + '/') && key.length <= 24 * MiB) {
          const body = key.slice(comma + 1)
          const raw = header[2] ? base64Bytes(body) : Buffer.from(decodeURIComponent(body))
          check(raw.length <= maxAsset, 'Inline asset exceeds the size limit.')
          register(key, kind, header[1]!, raw)
        }
      }
    } else {
      try { key = new URL(value, url).href } catch { /* Report the unresolvable reference below. */ }
    }
    const asset = keys.get(key)
    if (asset?.contentType.startsWith(kind + '/')) return asset.url
    warnings.add(`Some ${kind} references could not be resolved from captured bytes.`)
  }
  function cssUrls(css: string, kind: 'image' | 'font') {
    return css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)/giu, (_all, dq, sq, raw) => {
      const asset = reference(dq ?? sq ?? raw, kind)
      return asset ? `url("${asset}")` : 'none'
    })
  }
  let nodes = 0, password = false
  const headings: string[] = []
  function node(source: unknown, depth: number, visible: boolean, heading = false): JsonObject {
    check(++nodes <= 10_000 && depth <= 128, 'Snapshot exceeds the node or depth limit.')
    check(isObject(source) && text(source.tag, 128) && isObject(source.style) && Array.isArray(source.children), 'Invalid snapshot node.')
    const inputType = typeof source.inputType === 'string' ? source.inputType.toLowerCase() : undefined
    const safeControl = controlMetadata(source.tag, inputType, source.control)
    const type = inputType ?? (typeof safeControl?.type === 'string' ? safeControl.type : undefined)
    const sensitiveControl = source.tag === 'input' && ['password', 'hidden', 'file', 'email', 'tel'].includes(type ?? '')
    const style: Record<string, string> = Object.create(null)
    const entries = Object.entries(source.style)
    check(entries.length <= 256, 'Too many style properties.')
    for (const [key, val] of entries) {
      check(/^[a-zA-Z][a-zA-Z0-9-]{0,64}$/u.test(key) && !['constructor', 'prototype'].includes(key)
        && text(val, key === 'backgroundImage' ? 24 * MiB : 32_768), 'Invalid style property.')
      if (key === 'backgroundImage') style[key] = cssUrls(val, 'image')
      else if (!/url\s*\(/iu.test(val)) style[key] = val
      else warnings.add('Some CSS resource effects were omitted.')
    }
    const result: JsonObject = { tag: source.tag, rect: box(source.rect, ['x', 'y', 'w', 'h']), style }
    if (safeControl) result.control = safeControl
    if (source.tag === '#text' && source.textBox === 'range-single-line') result.textBox = source.textBox
    for (const key of ['box', 'scroll', 'textRect', 'captureRect']) {
      if (source[key] !== undefined) result[key] = box(source[key], key === 'box' ? ['w', 'h'] : key === 'scroll' ? ['x', 'y'] : ['x', 'y', 'w', 'h'])
    }
    for (const key of ['text', 'htmlId', 'componentName', 'inputType']) {
      if (sensitiveControl && key === 'text') continue
      if (source[key] !== undefined) {
        check(text(source[key], key === 'text' ? MiB : 4096), 'Invalid node text.')
        result[key] = source[key]
      }
    }
    if (source.styleScale !== undefined) {
      check(number(source.styleScale, 1000), 'Invalid CSS scale.')
      result.styleScale = source.styleScale
    }
    for (const key of ['enabled', 'rasterize', 'isTextLeaf']) {
      if (source[key] !== undefined) {
        check(typeof source[key] === 'boolean', 'Invalid node flag.')
        result[key] = source[key]
      }
    }
    const shown = visible && result.enabled !== false && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
    if (source.foreground !== undefined) check(typeof source.foreground === 'boolean', 'Invalid foreground evidence.')
    const range = source.tag === 'input' && source.inputType === 'range'
    const foreground = shown && source.foreground === true && !range
    if (shown && source.inputType === 'password' && (!foregroundText || foreground)) password = true
    const inHeading = heading || /^h[12]$/iu.test(source.tag)
    if (typeof result.text === 'string' && result.text.trim()) {
      foregroundText?.push(foreground ? result.text : null)
      if (shown && inHeading && (!foregroundText || foreground) && headings.length < 16) headings.push(result.text.slice(0, 256))
    }
    if (source.imageSrc) {
      check(typeof source.imageSrc === 'string', 'Invalid image reference.')
      result.imageSrc = reference(source.imageSrc, 'image')
    }
    if (source.svgSource) {
      check(typeof source.svgSource === 'string', 'Invalid SVG markup.')
      if (inertSvg(source.svgSource)) {
        result.svgSource = source.svgSource
        if (portableCapture) {
          if (!keys.has(source.svgSource) && keys.size < 1024) register(source.svgSource, 'image', 'image/svg+xml', Buffer.from(source.svgSource))
          result.imageSrc ??= keys.get(source.svgSource)?.url
        }
      }
      else warnings.add('An SVG with unsupported markup or linked content was omitted.')
    }
    if ((source.rasterize || source.captureRect || source.maskSrc || source.embedSrc) && !result.imageSrc && !result.svgSource) {
      warnings.add('Some embedded media or masks have only a placeholder.')
    }
    result.children = sensitiveControl ? [] : source.children.map(child => node(child, depth + 1, shown, inHeading))
    if (source.tag === 'progress') rebuildProgress(result, style, source.progress, warnings)
    if (source.tag === 'meter') warnings.add('The native meter value and fill were not reconstructed.')
    if (range) warnings.add('The native range slider track and thumb were not reconstructed.')
    return result
  }
  const snapshot: JsonObject = { url, viewport, dpr: snap.dpr, root: node(snap.root, 1, true) }
  if (snap.truncated) warnings.add('The source snapshot was truncated.')
  if (snap.documentHeight !== undefined) {
    check(number(snap.documentHeight) && snap.documentHeight > 0, 'Invalid page height.')
    snapshot.documentHeight = snap.documentHeight
  }
  if (text(snap.pageBackground, 128)) snapshot.pageBackground = snap.pageBackground
  if (snap.fontFaces !== undefined) {
    check(Array.isArray(snap.fontFaces) && snap.fontFaces.length <= 2048, 'Invalid font faces.')
    snapshot.fontFaces = snap.fontFaces.flatMap(face => {
      check(isObject(face) && text(face.family, 256) && typeof face.src === 'string', 'Invalid font face.')
      const src = cssUrls(face.src, 'font')
      if (!src.includes('url("https://penx-assets.invalid/')) return []
      return [{ family: face.family, src, weight: text(face.weight, 64) ? face.weight : undefined, style: text(face.style, 64) ? face.style : undefined }]
    })
  }
  return { url, title: value.title, warnings, headings, password, foregroundText, portableCapture,
    viewportCapture: snap.scope === 'viewport' || snap.documentHeight === undefined, payload: { version: 1, snapshot, images, fonts } }
}

const elements = new Set(['a', 'button', 'input', 'textarea', 'select'])
const buttonTypes = new Set(['button', 'reset', 'submit'])
const inputTypes = new Set('button checkbox color date datetime-local email month number password radio range reset search submit tel text time url week'.split(' '))
const textInputTypes = new Set(['text', 'search', 'number', 'url'])
const secret = /-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+[\w.~+/=-]{8,}|\beyJ[\w-]{8,}\.eyJ[\w-]{4,}\.[\w-]+/u

function controlMetadata(tag: string, inputType: string | undefined, source: unknown) {
  if (!elements.has(tag)) return
  const attributes = isObject(source) && source.element === tag ? source : {}
  // A legacy snapshot can contain standalone <a> markup without an actual link.
  if (tag === 'a' && attributes.element !== 'a') return
  const safe = (value: unknown): value is string => text(value, 256) && !!value.trim() && !secret.test(value) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)
  const supplied = typeof attributes.type === 'string' ? attributes.type : undefined
  const type = tag === 'input' ? inputType ?? supplied ?? 'text' : tag === 'button' ? supplied ?? 'button' : undefined
  if ((tag === 'button' && !buttonTypes.has(type!)) || (tag === 'input' && !inputTypes.has(type!))) return
  const result: JsonObject = { element: tag }
  if (tag === 'a') {
    if (safe(attributes.label)) result.label = attributes.label.trim()
    return result
  }
  if (type) result.type = type
  if (attributes.disabled === true) result.disabled = true
  if (['checkbox', 'radio'].includes(type ?? '') && typeof attributes.checked === 'boolean') result.checked = attributes.checked
  if (['password', 'email', 'tel'].includes(type ?? '')) return result
  if (safe(attributes.label)) result.label = attributes.label.trim()
  if ((tag === 'input' || tag === 'textarea') && safe(attributes.placeholder)) result.placeholder = attributes.placeholder.trim()
  if ((tag === 'textarea' || tag === 'input' && textInputTypes.has(type ?? '')) && (attributes.contentSource === 'value' || attributes.contentSource === 'placeholder')) {
    result.contentSource = attributes.contentSource
  }
  if (tag === 'select' && Array.isArray(attributes.options)) {
    result.options = attributes.options.slice(0, 25).flatMap((option, index) => isObject(option) && safe(option.label)
      ? [{ value: String(index), label: option.label.trim(), ...(option.disabled === true && { disabled: true }), ...(option.selected === true && { selected: true }) }]
      : [])
  }
  return result
}
