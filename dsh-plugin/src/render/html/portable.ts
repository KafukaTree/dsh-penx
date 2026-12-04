import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5'
import { isObject, nodePaths, type JsonObject } from '../../mcp-document'
import { AssetError, readImageAsset } from '../assets'
import { escapeHtml, nodeChildren } from './geometry'
import { RenderDocument } from './source'

type HtmlNode = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']

function visitElements(node: HtmlNode, visit: (element: Element) => void) {
  if ('tagName' in node) visit(node)
  if ('childNodes' in node) for (const child of node.childNodes) visitElements(child, visit)
}

const rasterData = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z\d+/=\s]+$/i
const strokeWidth = /^([\d.]+)px$/u
const strokeColor = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([a-z+\-\d.,%\s/]+\))$/iu
const strokeProperties = new Set(['border', 'border-width', 'border-style', 'border-color'])

// Pen paints a frame stroke inside its box without shrinking the content box,
// while a CSS border pushes the content inward by its own width. Draw a uniform
// solid stroke as an inset shadow so exported layers keep Pen's geometry.
export function paintStrokesWithoutLayout(style: string): string {
  const parsed = style.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const index = part.indexOf(':')
    return index < 0 ? null : { property: part.slice(0, index).trim().toLowerCase(), value: part.slice(index + 1).trim() }
  })
  if (parsed.some(item => item === null)) return style
  const entries = parsed as { property: string; value: string }[]
  if (entries.some(item => /^border-(?:top|right|bottom|left)/u.test(item.property))) return style
  if (entries.some(item => item.property === 'box-sizing' && item.value.toLowerCase() !== 'border-box')) return style
  const shorthand = entries.filter(item => item.property === 'border')
  const width = entries.find(item => item.property === 'border-width')
  const kind = entries.find(item => item.property === 'border-style')
  const color = entries.find(item => item.property === 'border-color')
  let thickness: string
  let paint: string
  if (shorthand.length) {
    if (shorthand.length > 1 || width || kind || color) return style
    const match = /^([\d.]+)px\s+solid\s+(.+)$/iu.exec(shorthand[0]!.value)
    if (!match) return style
    thickness = match[1]!
    paint = match[2]!
  } else {
    if (!width || !kind || !color) return style
    const match = strokeWidth.exec(width.value)
    if (!match || kind.value.toLowerCase() !== 'solid') return style
    thickness = match[1]!
    paint = color.value
  }
  if (!strokeColor.test(paint) || !(Number(thickness) > 0)) return style
  const kept = entries.filter(item => !strokeProperties.has(item.property))
  const inset = `inset 0 0 0 ${thickness}px ${paint}`
  const shadow = kept.find(item => item.property === 'box-shadow')
  if (shadow) shadow.value = shadow.value.toLowerCase() === 'none' ? inset : `${inset}, ${shadow.value}`
  else kept.push({ property: 'box-shadow', value: inset })
  return kept.map(item => `${item.property}: ${item.value}`).join('; ')
}

export function checkCss(css: string, allowAssets: boolean) {
  const declarations = css.replace(/\/\*[\s\S]*?\*\//gu, '')
  if (/@import\b|(?:image-set|image|paint|src)\s*\(|\\|\/\*|<\/style/i.test(declarations)) throw new Error('unsupported external or indirect CSS resource')
  for (const match of declarations.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gis)) {
    const href = match[2] || ''
    if (href.startsWith('#') || rasterData.test(href)) continue
    if (allowAssets && /^assets\/[a-f\d]{64}\.(?:png|jpg|webp|gif|svg|avif|woff2)$/.test(href)) continue
    throw new Error('CSS contains an image or font URL outside the offline bundle')
  }
}

// Original SVG bytes can travel as a standalone file only if all its drawing
// resources travel with them. Preserve the original bytes after verification.
export function checkStandaloneSvg(svg: string) {
  if (/<!ENTITY|<\?xml-stylesheet|<!DOCTYPE[^>]*\bSYSTEM\b/i.test(svg)) throw new Error('SVG contains an external XML dependency')
  const doctype = /<!DOCTYPE[^>]*\bPUBLIC\b[^>]*>/i.exec(svg)?.[0]
  if (doctype && !/^<!DOCTYPE\s+svg\s+PUBLIC\s+"-\/\/W3C\/\/DTD SVG 1\.1\/\/EN"\s+"https?:\/\/www\.w3\.org\/Graphics\/SVG\/1\.1\/DTD\/svg11\.dtd"\s*>$/iu.test(doctype)) throw new Error('SVG contains an external XML dependency')
  const fragment = parseFragment(svg)
  const roots = fragment.childNodes.filter((item): item is Element => 'tagName' in item)
  if (roots.length !== 1 || roots[0]?.tagName !== 'svg') throw new Error('expected a standalone SVG document')
  let hasRaster = false
  visitElements(roots[0], element => {
    if (['script', 'foreignObject', 'iframe', 'a', 'set', 'animate', 'animateTransform', 'animateMotion'].includes(element.tagName)) {
      throw new Error(`SVG contains unsupported active element ${element.tagName}`)
    }
    if (element.tagName === 'style') {
      for (const child of element.childNodes) if ('value' in child) checkCss(child.value, false)
    }
    for (const { name, value } of element.attrs) {
      if (/^on/i.test(name)) throw new Error('SVG contains an event handler')
      if (name === 'href' || name === 'src' || name === 'base') {
        if (value.startsWith('#')) continue
        if (rasterData.test(value)) { hasRaster = true; continue }
        throw new Error('SVG contains a reference to another file or network resource')
      }
      if (name === 'style' || /url\s*\(/i.test(value)) checkCss(value, false)
    }
    if (element.tagName === 'image') hasRaster = true
  })
  return { hasRaster }
}

interface ResourceUse { selectionId: string; nodeId: string; kind: 'image' | 'icon' | 'vector'; source: string }
interface Resource { path: string; sha256: string; mime: string; bytes: number; uses: ResourceUse[] }
export interface ExportIssue {
  selectionId: string
  nodeId: string
  nodeName?: string
  kind: 'image'
  code: string
  detail: string
}

function pngChunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([length, body, checksum])
}

// One unreadable image must not abort the whole export, so a failed fill is
// replaced by a transparent pixel that keeps the layer box and layout intact.
const transparentPixel = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
  pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
  pngChunk('IEND', Buffer.alloc(0)),
])

export class BundleAssets {
  readonly resources = new Map<string, Resource>()
  readonly fonts = new Map<string, { path: string; sha256: string; bytes: number; family: string }>()
  readonly issues: ExportIssue[] = []
  private readonly images = new Map<string, ReturnType<typeof readImageAsset>>()

  constructor(private readonly folder: string, private readonly observe: (path: string) => void) {}

  private put(raw: Buffer, mime: string, ext: string, use: ResourceUse) {
    const sha256 = createHash('sha256').update(raw).digest('hex')
    const path = `assets/${sha256}.${ext}`
    let entry = this.resources.get(path)
    if (!entry) {
      if (mime === 'image/svg+xml') checkStandaloneSvg(raw.toString('utf8'))
      writeFileSync(join(this.folder, path), raw, { flag: 'wx', mode: 0o600 })
      entry = { path, mime, sha256, bytes: raw.length, uses: [] }
      this.resources.set(path, entry)
    }
    if (!entry.uses.some(item => item.selectionId === use.selectionId && item.nodeId === use.nodeId && item.kind === use.kind && item.source === use.source)) entry.uses.push(use)
    return path
  }

  font(raw: Buffer, family: string) {
    const sha256 = createHash('sha256').update(raw).digest('hex')
    const path = `assets/${sha256}.woff2`
    if (!this.fonts.has(path)) {
      writeFileSync(join(this.folder, path), raw, { flag: 'wx', mode: 0o600 })
      this.fonts.set(path, { path, sha256, bytes: raw.length, family })
    }
    return path
  }

  image(url: unknown, base: string | undefined, selectionId: string, nodeId: string, nodeName?: string) {
    const key = JSON.stringify([base, url])
    let image = this.images.get(key)
    if (!image) {
      try {
        image = readImageAsset(url, base, this.observe)
      } catch (error) {
        this.issues.push({ selectionId, nodeId, ...(nodeName && { nodeName }), kind: 'image',
          code: error instanceof AssetError ? error.code : 'unknown',
          detail: error instanceof Error ? error.message : String(error) })
        return this.put(transparentPixel, 'image/png', 'png', { selectionId, nodeId, kind: 'image', source: 'penx-placeholder' })
      }
      // Only restore artwork for an intact importer-generated pair. An edited
      // PNG or a missing SVG must continue to export exactly as it appears.
      const pair = typeof url === 'string' && /^(.*\bimage-\d+\.svg)\.([a-f\d]{64})\.([a-f\d]{64})\.png$/u.exec(url)
      if (pair && createHash('sha256').update(image.raw).digest('hex') === pair[3]) {
        try {
          const vector = readImageAsset(pair[1], base, this.observe)
          if (createHash('sha256').update(vector.raw).digest('hex') === pair[2]) {
            checkStandaloneSvg(vector.raw.toString('utf8'))
            image = vector
          }
        } catch { /* The saved image remains usable on its own. */ }
      }
      this.images.set(key, image)
    }
    return this.put(image.raw, image.mime, image.ext, { selectionId, nodeId, kind: 'image', source: image.source })
  }

  vector(svg: string, selectionId: string, nodeId: string, kind: 'icon' | 'vector', source: string) {
    return this.put(Buffer.from(svg), 'image/svg+xml', 'svg', { selectionId, nodeId, kind, source })
  }
}

export interface ProjectedSelection {
  id: string
  key: string
  name: string
  type: string
  root: JsonObject
  nodeIds: Map<string, string>
  types: Map<string, string>
  names: Map<string, string>
  controls: Map<string, unknown>
  warnings: Set<string>
  nativeUnsupported: Set<string>
}

export function projectSelections(data: JsonObject, file: string, ids: string[], assets: BundleAssets,
  observe: (file: string) => void, connectedSizing = false): ProjectedSelection[] {
  const requested = new Set(ids.flatMap(id => [id, id.split('/')[0]]))
  const paths = new Map<string, JsonObject[]>()
  for (const path of nodePaths(data)) {
    const id = path.at(-1)?.id
    if (typeof id !== 'string' || !requested.has(id)) continue
    if (paths.has(id)) throw new Error(`Ambiguous saved node ID ${JSON.stringify(id)}.`)
    paths.set(id, path)
  }
  const source = new RenderDocument(data, file, undefined, observe)
  let serial = 0
  return ids.map((selectionId, index) => {
    const [firstId, ...inside] = paths.has(selectionId) ? [selectionId] : selectionId.split('/')
    const path = paths.get(firstId!)
    if (!path || inside.some(id => !id)) throw new Error(`Saved node not found: ${JSON.stringify(selectionId)}`)
    const nodeIds = new Map<string, string>()
    const types = new Map<string, string>()
    const names = new Map<string, string>()
    const controls = new Map<string, unknown>()
    const warnings = new Set<string>()
    const nativeUnsupported = new Set<string>()
    let name = '', type = ''

    function rebase(value: unknown, id: string, nodeName?: string): unknown {
      if (Array.isArray(value)) return value.filter(item => !isObject(item) || item.enabled !== false).map(item => rebase(item, id, nodeName))
      if (!isObject(value) || value.enabled === false) return value
      if (value.type === 'image') return { ...value, url: assets.image(value.url, source.imageDirectory(value), selectionId, id, nodeName) }
      if (value.type === 'shader') nativeUnsupported.add(`Layer ${id} uses a shader that needs its original runtime.`)
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebase(item, id, nodeName)]))
    }

    function project(input: JsonObject, prefix: string, refRoot?: string): JsonObject | undefined {
      return source.withTheme(input.theme, () => {
        const node = source.resolveNode(input)
        if (node.enabled === false) return undefined
        if (!refRoot && (typeof node.id !== 'string' || !node.id)) throw new Error(`A layer in ${selectionId} has no saved ID.`)
        const id = refRoot ?? prefix + String(node.id)
        if (node.type === 'ref') return source.withInstance(node, instance => project(instance, `${id}/`, id),
          reason => { throw new Error(`Cannot export ${id}: ${reason} component reference ${JSON.stringify(node.ref)}.`) },
          override => { throw new Error(`Cannot resolve ${id} instance override ${JSON.stringify(override)}.`) })
        if (typeof node.type !== 'string' || node.type === 'page') throw new Error('Select a drawable layer inside the saved page.')
        if (types.has(id)) throw new Error(`Ambiguous layer ${JSON.stringify(id)} in selection ${selectionId}.`)
        const projectedId = `px${++serial}`
        nodeIds.set(projectedId, id)
        types.set(id, node.type)
        if (typeof node.name === 'string' && node.name) names.set(id, node.name)
        if (node.type === 'browser' || node.type === 'script') nativeUnsupported.add(`Layer ${id} is a ${node.type} and needs its original runtime.`)
        const { children, metadata: _metadata, context: _context, reusable: _reusable, theme: _theme, ...properties } = node
        if (connectedSizing && isObject(_metadata) && Object.hasOwn(_metadata, 'penxControl')) controls.set(id, _metadata.penxControl)
        const result: JsonObject = { ...properties, id: projectedId, ...(node.type === 'variants' && { type: 'frame' }) }
        for (const key of ['fill', 'stroke', 'effect']) if (Object.hasOwn(properties, key)) {
          result[key] = rebase(properties[key], id, typeof node.name === 'string' ? node.name : undefined)
        }
        if (Array.isArray(children)) result.children = nodeChildren(node).map(child => project(child, prefix)).filter(Boolean)
        return result
      })
    }

    function select(input: JsonObject, remaining: string[], id: string, prefix = ''): JsonObject | undefined {
      return source.withTheme(input.theme, () => {
        const node = source.resolveNode(input)
        if (!remaining.length) {
          name = String(node.name || id)
          type = String(node.type)
          return project(input, prefix, id)
        }
        if (node.type !== 'ref') throw new Error(`Only a component instance can contain the saved layer path ${selectionId}.`)
        return source.withInstance(node, instance => {
          const [next, ...rest] = remaining
          const matches = [...nodePaths(instance)].filter(path => path.at(-1)?.id === next)
          if (matches.length !== 1) throw new Error(`Unresolved or ambiguous instance layer ${selectionId}.`)
          const lineage = matches[0]!
          const theme = Object.assign({}, ...[instance, ...lineage].map(item => item.theme).filter(isObject))
          return source.withTheme(theme, () => select(lineage.at(-1)!, rest, `${id}/${next}`, `${id}/`))
        }, reason => { throw new Error(`Cannot export ${id}: ${reason} component reference ${JSON.stringify(node.ref)}.`) })
      })
    }

    const theme = Object.assign({}, ...path.map(item => item.theme).filter(isObject))
    const root = source.withTheme(theme, () => select(path.at(-1)!, inside, firstId!))
    if (!root) throw new Error(`The selected layer ${selectionId} is disabled in the saved design.`)
    root.x = 0
    root.y = 0
    delete root.layoutPosition
    for (const axis of connectedSizing ? [] : ['width', 'height']) {
      const value = root[axis]
      if (typeof value !== 'string' || !value.startsWith('fill_container')) continue
      const fallback = /^fill_container\((\d+(?:\.\d+)?)\)$/.exec(value)?.[1]
      if (fallback) root[axis] = Number(fallback)
      warnings.add(`The detached ${axis} of ${selectionId} uses ${fallback ? `its saved ${fallback}px fallback` : 'the available container size'}.`)
    }
    return { id: selectionId, key: `selection-${index + 1}`, name, type, root, nodeIds, types, names, controls, warnings, nativeUnsupported }
  })
}

const fallbackTags = new Set(['div', 'span', 'br', 'img'])
const fallbackAttributes = new Set(['class', 'style', 'data-pen-id', 'data-pen-node-id', 'data-pen-type', 'data-name', 'src', 'alt'])

/** Convert the renderer's declarations into readable, reusable classes. The
 * HTML parser also decodes quoted CSS values before they move into a file. */
export function externalStyles(body: string, initial: string, key: string, ids: ReadonlyMap<string, string>) {
  checkCss(initial, true)
  const fragment = parseFragment(body)
  const classes = new Map<string, string>()
  visitElements(fragment, element => {
    if (ids.size && (!fallbackTags.has(element.tagName) || element.attrs.some(attr => !fallbackAttributes.has(attr.name)))) throw new Error('Unsupported markup in the CSS preview fragment')
    if (ids.size && element.tagName === 'img' && !/^assets\/[a-f\d]{64}\.svg$/u.test(element.attrs.find(attr => attr.name === 'src')?.value ?? '')) throw new Error('Unresolved vector in the CSS preview fragment')
    const style = element.attrs.find(attr => attr.name === 'style')
    for (const attr of element.attrs) {
      if (attr.name === 'data-pen-id' || attr.name === 'data-pen-node-id') attr.value = ids.get(attr.value) ?? attr.value
    }
    if (!style) return
    if (/[{}]/.test(style.value)) throw new Error('Layer style contains unsupported block syntax')
    const declarations = paintStrokesWithoutLayout(style.value)
    checkCss(declarations, true)
    let name = classes.get(declarations)
    if (!name) { name = `${key}-layer-${classes.size + 1}`; classes.set(declarations, name) }
    element.attrs.splice(element.attrs.indexOf(style), 1)
    const existing = element.attrs.find(attr => attr.name === 'class')
    if (existing) existing.value += ' ' + name
    else element.attrs.push({ name: 'class', value: name })
  })
  const rules = Array.from(classes, ([style, name]) => `.${name} {\n  ${style.trim().replace(/;\s*$/u, '')};\n}`)
  return { body: serialize(fragment), css: [initial, ...rules].join('\n\n') + '\n' }
}

export function portablePage(title: string, body: string, css?: string) {
  const policy = "default-src 'none'; img-src 'self' data:; style-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'none'"
  return `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">\n<meta http-equiv="Content-Security-Policy" content="${policy}"><title>${escapeHtml(title)}</title>${css ? `\n<link rel="stylesheet" href="${css}">` : ''}</head>\n<body>${body}</body></html>\n`
}
