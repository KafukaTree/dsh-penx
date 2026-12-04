import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parse, parseFragment, serializeOuter, type DefaultTreeAdapterMap } from 'parse5'
import { resolvePenProcess } from '../../scripts/runtime-paths.mjs'
import { iterNodes, walk } from '../design/document'
import { errorCode, isObject, loadDocument, openSavedFile, type JsonObject } from '../mcp-document'
import { genericFontStack, shadowCss } from './html/style'

type Element = DefaultTreeAdapterMap['element']
type Node = DefaultTreeAdapterMap['node']

interface Layer {
  id: string
  key: string
  nodeIds?: ReadonlyMap<string, string>
  onUnavailable?: (reason: string) => void
}

export interface Fragment {
  body: string
  css: string
  vectors: { nodeId: string; svg: string }[]
  warnings: string[]
  fonts: string[]
}

const run = promisify(execFile)
const assetPath = /^assets\/[a-f\d]{64}\.(?:png|jpg|gif|webp|svg|avif)$/u
const svgNamespace = 'http://www.w3.org/2000/svg'
const htmlTags = new Set(['div', 'span', 'br', 'img'])
const svgTags = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline'])
const svgAttributes = new Set(('viewBox preserveAspectRatio d points x y width height rx ry cx cy r x1 y1 x2 y2 '
  + 'transform fill stroke opacity fill-opacity fill-rule clip-rule stroke-width stroke-opacity stroke-linecap '
  + 'stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset vector-effect').split(' '))
const cssProperties = new Set(('align-items align-self backdrop-filter background background-blend-mode background-clip background-color '
  + 'background-image background-origin background-position background-repeat background-size border border-bottom border-color '
  + 'border-left border-radius border-right border-style border-top border-width bottom box-shadow box-sizing color column-gap '
  + 'display filter flex flex-basis flex-direction flex-grow flex-shrink flex-wrap font-family font-size font-style font-weight '
  + 'gap height justify-content left letter-spacing line-height margin max-height max-width min-height min-width mix-blend-mode '
  + 'object-fit opacity outline outline-offset overflow padding position right row-gap text-align text-decoration text-decoration-color '
  + 'text-decoration-line text-overflow text-transform top transform transform-origin vertical-align visibility white-space width '
  + 'word-break word-wrap z-index').split(' '))
const cssFunctions = new Set(('rgb rgba hsl hsla calc min max clamp linear-gradient radial-gradient conic-gradient '
  + 'repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient matrix matrix3d translate '
  + 'translatex translatey translate3d rotate rotatex rotatey rotatez scale scalex scaley skew skewx skewy '
  + 'blur brightness contrast drop-shadow grayscale hue-rotate invert opacity saturate sepia inset circle ellipse').split(' '))
const vendorReset = '*,::before,::after{box-sizing:border-box;}body{margin:0;}'
const fragmentReset = ':where([data-pen-root], [data-pen-root] *, [data-pen-root]::before, [data-pen-root]::after, [data-pen-root] *::before, [data-pen-root] *::after) { box-sizing: border-box; }'

function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function* elements(node: Node, owner?: string): Generator<{ el: Element; owner: string | undefined }> {
  if ('tagName' in node) {
    owner = attr(node, 'data-pencil-id') ?? owner
    yield { el: node, owner }
  }
  if ('childNodes' in node) for (const child of node.childNodes) yield* elements(child, owner)
}

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find(item => item.name === name)?.value
}

function images(value: unknown, urls: Set<string>) {
  if (Array.isArray(value)) for (const item of value) images(item, urls)
  if (!isObject(value) || value.enabled === false) return
  required(value.type !== 'shader', 'The projection contains a shader requiring its original runtime.')
  if (value.type === 'image') {
    required(typeof value.url === 'string' && assetPath.test(value.url), 'The projection contains an image outside the offline asset directory.')
    urls.add(value.url)
  } else {
    for (const item of Object.values(value)) images(item, urls)
  }
}

async function stagedAssets(input: string) {
  const directory = join(dirname(input), 'assets')
  const info = await lstat(directory).catch(error => { if (errorCode(error) !== 'ENOENT') throw error })
  const result = new Set<string>()
  if (!info) return result
  required(info.isDirectory(), 'The staged asset directory must be a local directory.')
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = `assets/${entry.name}`
    if (assetPath.test(path)) {
      required(entry.isFile(), 'Staged images must be local regular files.')
      if ((await lstat(join(directory, entry.name))).size) result.add(path)
    }
  }
  return result
}

async function exportHtml(input: string, ids: string[], scratch: string, signal?: AbortSignal) {
  const cli = await resolvePenProcess()
  const output = join(scratch, 'layers.html')
  const options = { includeLayerIds: true, includeLayerNames: true }
  const operation = `Export(${JSON.stringify(ids)}, "html-css", ${JSON.stringify(output)}, ${JSON.stringify(options)})`
  const child = run(cli.file, [...cli.args, 'interactive', '--in', input, '--out', join(scratch, 'session.pen')], {
    cwd: scratch, env: { ...cli.env, NO_UPDATE_NOTIFIER: '1' },
    signal, timeout: 90_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
  })
  // An early CLI exit can close stdin. The process result and fresh file below decide success.
  child.child.stdin?.on('error', () => {})
  child.child.stdin?.end(`execute(${JSON.stringify({ input: operation })})\nexit()\n`)
  const { stdout, stderr } = await child
  const file = await openSavedFile(output, true).catch(() => {
    const detail = (stderr.trim() || stdout.trim()).slice(-700)
    throw new Error(`Pen did not produce a fresh HTML file.${detail ? ` ${detail}` : ''}`)
  })
  try {
    const { size } = await file.stat()
    required(size > 0 && size <= 64 * 1024 * 1024, 'Pen produced an empty HTML file or exceeded the 64 MiB limit.')
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

function exportedDocument(markup: string) {
  const doc = parse(markup)
  required(doc.childNodes.some(node => node.nodeName === '#documentType'), 'Pen produced an incomplete HTML document.')
  const html = doc.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'html')
  const head = html?.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'head')
  const body = html?.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'body')
  required(head && body, 'Pen produced no HTML head or body.')
  const fonts = new Set<string>()
  const fontLinks: string[] = []
  let css = ''
  for (const node of head.childNodes) {
    if (!('tagName' in node)) continue
    if (node.tagName === 'meta' && !attr(node, 'http-equiv')) continue
    if (node.tagName === 'style') {
      const text = node.childNodes.map(child => 'value' in child ? child.value : '').join('')
      required(text.replace(/\s+/gu, '') === vendorReset, 'Pen emitted a stylesheet that cannot be isolated in this fragment.')
      css = fragmentReset
      continue
    }
    if (node.tagName === 'link') {
      const href = attr(node, 'href') ?? ''
      const url = URL.parse(href)
      if (attr(node, 'rel') === 'preconnect' && ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'].includes(url?.origin ?? '')) continue
      if (attr(node, 'rel') === 'stylesheet' && url?.origin === 'https://fonts.googleapis.com' && url.pathname === '/css2') {
        for (const family of url.searchParams.getAll('family')) fonts.add(family.split(':')[0]!)
        fontLinks.push(href)
        continue
      }
    }
    throw new Error(`Unsupported dependency in the Pen HTML head (${node.tagName}).`)
  }
  const ids = new Map<string, Element | null>()
  for (const { el } of elements(body)) {
    const id = attr(el, 'data-pencil-id')
    if (id) ids.set(id, ids.has(id) ? null : el)
  }
  return { ids, fonts, css, fontLinks }
}

// The Pen CSS exporter uses plain inline declarations. Accept its static values and
// named drawing functions. Every image URL must identify a staged file used by this selection.
function checkValue(value: string, property: string, resource: (url: string) => void) {
  required(!/[\\{}<>@\p{Cc}]/u.test(value), `Unsupported CSS value for ${property}.`)
  let tokens = value.replace(/url\(\s*(["']?)(assets\/[\w./-]+)\1\s*\)/giu, (_match, _quote, url: string) => {
    resource(url)
    return 'asset'
  })
  if (property === 'font-family') tokens = tokens.replace(/"[^"\\]*"|'[^'\\]*'/gu, 'font')
  required(!/\/\*|\*\//u.test(tokens) && /^[\p{L}\p{N}#_.%(),+*/\s-]+$/u.test(tokens), `Unsupported CSS value for ${property}.`)
  for (const match of tokens.matchAll(/([\p{L}\p{N}_-]+)\s*\(/gu)) {
    required(cssFunctions.has(match[1]!.toLowerCase()), `Unsupported CSS function in ${property}.`)
  }
}

function declarations(style: string, resource: (url: string) => void) {
  return style.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const match = /^([a-z][a-z-]*):\s*(.+)$/su.exec(part)
    required(match, 'Unsupported inline CSS declaration in Pen HTML.')
    const property = match[1]!, value = match[2]!
    required(cssProperties.has(property), `Unsupported Pen CSS property ${property}.`)
    required(property !== 'position' || ['relative', 'absolute', 'static'].includes(value), 'Pen HTML requires positioning outside this fragment.')
    checkValue(value, property, resource)
    return { property, value }
  })
}

function positioned(style: ReturnType<typeof declarations>, root: boolean) {
  const entries = style.filter(item => !['position', 'left', 'top', 'right', 'bottom', 'z-index'].includes(item.property))
  const value = entries.map(item => `${item.property}: ${item.value}`)
  if (root) value.push('position: relative', 'left: 0px', 'top: 0px')
  return value.join('; ')
}

function shadowList(value: string): string[] {
  const shadows = []
  let depth = 0, start = 0
  for (const match of value.matchAll(/[(),]/gu)) {
    if (match[0] === '(') depth++
    else if (match[0] === ')') depth--
    else if (!depth) {
      shadows.push(value.slice(start, match.index).trim())
      start = match.index + 1
    }
  }
  shadows.push(value.slice(start).trim())
  return shadows
}

function retainSourceStyles(el: Element, node: JsonObject | undefined, root: boolean,
  resource: (url: string) => void, font: (value: string) => void) {
  const existing = el.attrs.find(a => a.name === 'style')
  const style = declarations(existing?.value ?? '', resource)
  const byProperty = new Map(style.map(item => [item.property, item]))
  const family = node?.type === 'text' ? genericFontStack(node.fontFamily) : undefined
  const effects = Array.isArray(node?.effect) ? node.effect : [node?.effect]
  const inset = effects.map(effect => shadowCss(effect, true)).filter(Boolean)
  if (family) {
    const previous = byProperty.get('font-family')
    if (previous) previous.value = family
    else style.push({ property: 'font-family', value: family })
  }
  if (inset.length) {
    const previous = byProperty.get('box-shadow')
    const outer = previous && previous.value !== 'none'
      ? shadowList(previous.value).filter(shadow => !/(?:^|\s)inset(?:\s|$)/iu.test(shadow)) : []
    const value = [...inset, ...outer].join(', ')
    if (previous) previous.value = value
    else style.push({ property: 'box-shadow', value })
  }
  for (const item of style) if (item.property === 'font-family') font(item.value)
  if (root || family || inset.length) {
    const value = root ? positioned(style, true) : style.map(item => `${item.property}: ${item.value}`).join('; ')
    if (existing) existing.value = value
    else el.attrs.push({ name: 'style', value })
  }
}

function fragment(layer: Layer, root: Element, source: JsonObject, paints: ReadonlyMap<string, Set<string>>,
  assets: ReadonlySet<string>, doc: ReturnType<typeof exportedDocument>): Fragment {
  // Selections can overlap. A fresh subtree lets each copy rebase its own root and map its own IDs.
  const copy = parseFragment(serializeOuter(root)).childNodes[0]
  required(copy && 'tagName' in copy, 'Missing selected root in the Pen HTML.')
  const expected = new Map<string, JsonObject>()
  for (const node of walk(source)) {
    if (node.enabled === false || typeof node.id !== 'string') continue
    expected.set(node.id, node)
  }
  const seen = new Set<string>()
  const usedImages = new Map<string, Set<string>>()
  const usedFonts = new Set<string>()
  const localFonts = new Set<string>()
  for (const node of expected.values()) {
    if (node.type !== 'text' || typeof node.fontFamily !== 'string') continue
    const family = node.fontFamily.trim()
    if (!family || genericFontStack(family)) continue
    if ([...doc.fonts].some(web => web.toLowerCase() === family.toLowerCase())) continue
    localFonts.add(family)
  }
  const vectors: Fragment['vectors'] = []
  const font = (value: string) => {
    const stack = value.split(',').map(item => item.trim().replace(/^["']|["']$/gu, '').toLowerCase())
    for (const family of doc.fonts) if (stack.includes(family.toLowerCase())) usedFonts.add(family)
  }
  const svgRoots: { element: Element; id: string }[] = []
  for (const { el, owner } of elements(copy)) {
    const svg = el.namespaceURI === svgNamespace
    required((svg ? svgTags : htmlTags).has(el.tagName), `Unsupported Pen HTML element ${el.tagName}.`)
    for (const child of el.childNodes) {
      required('tagName' in child || (child.nodeName === '#text' && 'value' in child && (!svg || !child.value.trim())), 'Unsupported content in Pen HTML.')
    }
    const resource = (url: string) => {
      required(!svg && owner && assets.has(url) && paints.get(owner)?.has(url), 'Pen HTML refers to an image outside the staged assets of its layer.')
      const used = usedImages.get(owner) ?? new Set<string>()
      used.add(url)
      usedImages.set(owner, used)
    }
    const projected = attr(el, 'data-pencil-id')
    const node = projected === undefined ? undefined : expected.get(projected)
    if (projected !== undefined) {
      const id = layer.nodeIds ? layer.nodeIds.get(projected) : projected
      required(node && id && !seen.has(projected), 'Pen HTML contains an unexpected or duplicate layer ID.')
      seen.add(projected)
      if (node.type === 'icon' || node.type === 'path') {
        required(el.tagName === 'svg' && [...elements(el)].some(({ el: item }) => item.tagName === 'path' && attr(item, 'd')), `Pen omitted vector geometry for ${id}.`)
      }
      if (el.tagName === 'svg') svgRoots.push({ element: el, id })
    }
    retainSourceStyles(el, node, el === copy, resource, font)
    for (const a of el.attrs) {
      if (a.name === 'data-pencil-id') {
        a.name = 'data-pen-node-id'
        a.value = layer.nodeIds?.get(a.value) ?? a.value
      } else if (['data-pencil-name', 'data-icon-name', 'data-icon-set'].includes(a.name)) {
        continue
      } else if (a.name === 'style') {
        continue
      } else if (svg && a.name === 'xmlns' && a.value === svgNamespace) {
        continue
      } else if (svg && svgAttributes.has(a.name) && !a.namespace) {
        checkValue(a.value, a.name, () => { throw new Error('Unsupported URL in SVG paint.') })
      } else if (!svg && el.tagName === 'img' && a.name === 'src') {
        resource(a.value)
      } else if (!svg && el.tagName === 'img' && a.name === 'alt') {
        continue
      } else {
        throw new Error(`Unsupported attribute ${a.name} on ${el.tagName} in Pen HTML.`)
      }
    }
  }
  for (const id of expected.keys()) {
    const original = layer.nodeIds?.get(id) ?? id
    required(seen.has(id), `Pen omitted layer ${original}.`)
    for (const url of paints.get(id) ?? []) required(usedImages.get(id)?.has(url), `Pen omitted an image used by layer ${original}.`)
  }
  copy.attrs.push({ name: 'data-pen-root', value: '' })
  const body = serializeOuter(copy)
  for (const { element, id } of svgRoots) {
    // Standalone SVG is XML. Remove HTML-only layer metadata and parent positioning.
    for (const { el: part } of elements(element)) part.attrs = part.attrs.filter(a => !a.name.startsWith('data-'))
    const style = element.attrs.find(a => a.name === 'style')
    if (style) style.value = positioned(declarations(style.value, () => { throw new Error('Unsupported URL in standalone SVG.') }), false)
    if (!attr(element, 'xmlns')) element.attrs.push({ name: 'xmlns', value: svgNamespace })
    vectors.push({ nodeId: id, svg: serializeOuter(element) })
  }
  const warnings = [...localFonts].map(family => `Pen used the local font ${family}. The fragment relies on it being installed.`)
  return { body, css: doc.css, vectors, warnings, fonts: [...usedFonts] }
}

/** Export the caller's materialized 2.25 projection in one offline Pen session. Keys with unavailable fragments are omitted. */
export async function nativeHtmlFragments(input: string, layers: readonly Layer[], scratch: string, signal?: AbortSignal):
Promise<{ fragments: Map<string, Fragment>; fontLinks: string[]; families: string[] }> {
  signal?.throwIfAborted()
  const result = new Map<string, Fragment>()
  const empty = { fragments: result, fontLinks: [], families: [] }
  if (!layers.length) return empty
  input = resolve(input)
  const { data } = await loadDocument(input, false, true)
  required(data.version === '2.25' && !Object.keys(isObject(data.imports) ? data.imports : {}).length, 'Pen needs a materialized 2.25 projection with local assets.')
  const nodes = new Map<string, JsonObject>()
  const paints = new Map<string, Set<string>>()
  for (const node of iterNodes(data)) {
    required(typeof node.id === 'string' && !nodes.has(node.id), 'The projection has missing or duplicate layer IDs.')
    required(!['browser', 'script', 'ref'].includes(String(node.type)), 'The projection contains a layer requiring its original runtime.')
    nodes.set(node.id, node)
    const urls = new Set<string>()
    for (const paint of [node.fill, node.stroke, node.effect]) images(paint, urls)
    if (urls.size) paints.set(node.id, urls)
  }
  const selected = layers.filter(layer => {
    if (nodes.has(layer.id)) return true
    layer.onUnavailable?.('The layer is absent from the native projection.')
    return false
  })
  if (!selected.length) return empty
  const assets = await stagedAssets(input)
  const work = await mkdtemp(join(resolve(scratch), 'pen-html-'))
  try {
    const markup = await exportHtml(input, [...new Set(selected.map(layer => layer.id))], work, signal)
    const doc = exportedDocument(markup)
    for (const layer of selected) {
      signal?.throwIfAborted()
      try {
        const root = doc.ids.get(layer.id)
        required(root, 'Pen did not supply a unique HTML element for the selected layer.')
        result.set(layer.key, fragment(layer, root, nodes.get(layer.id)!, paints, assets, doc))
      } catch (error) {
        layer.onUnavailable?.(error instanceof Error ? error.message : String(error))
      }
    }
    const families = new Set([...result.values()].flatMap(item => item.fonts))
    return { fragments: result, fontLinks: doc.fontLinks, families: [...families] }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
