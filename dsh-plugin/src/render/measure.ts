import type { CDPSession } from 'playwright-core'
import { RevisionConflict } from '../design-storage'
import { designPath, loadReferenceDocument, nodePaths, revisionPattern, type JsonObject } from '../mcp-document'
import { assetUrl } from './assets'
import { browserHelper, findChrome } from './browser'
import { renderHtml } from './html'
import { ObservedResources } from './thumbnail-dependencies'

const NODE_LIMIT = 2000
const FONT_LIMIT = 120
const SUMMARY_BUDGET = 7600 // JSON.stringify(...).length in UTF-16 code units, before MCP wrapping.
const FULL_BUDGET = 6800 // Leaves room for the frame identity and scope note around the report.
const FULL_RESULT_LIMIT = 8191
const CONTRAST_SAMPLE = 20
// Node samples cost more than distinct values, so drop samples before dropping entries.
const FULL_LEVELS = [{ entries: 60, samples: 8 }, { entries: 60, samples: 2 }, { entries: 30, samples: 2 }, { entries: 30, samples: 1 },
  { entries: 15, samples: 1 }, { entries: 6, samples: 1 }]
const RELATIONS_BUDGET = 2500
const SUMMARY_NODE_LIMIT = 64
const MISSING_IMAGE = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#f2f2f1"/></svg>').toString('base64')
const MEASURE_CSS = `html, body { overflow: hidden; }
  #stage { margin: 0; overflow: visible; transform-origin: 0 0; }`

type Size = [number, number]
type Box = { x: number; y: number; width: number; height: number }
type Rgba = [number, number, number, number]

interface MeasuredFont {
  family: string
  size: string
  weight: string
  style: string
  lineHeight: string
  letterSpacing: string
  renderedFonts?: { family: string; postScriptName: string }[]
}

interface MeasuredNode {
  id: string
  name: string | null
  type: string | null
  parentId: string | null
  depth: number
  order: number
  paintOrder: number
  bounds: Box
  position: string
  zIndex: number
  display: string
  overflow: string
  flexDirection?: string
  gap?: string
  padding?: string
  color?: string
  backgroundColor?: string
  backgroundImage?: string
  borderRadius?: string
  borderWidth?: string
  borderColor?: string
  boxShadow?: string
  opacity?: string
  visibility?: string
  clippedBy?: string
  overhang?: Record<string, number>
  text?: string
  font?: MeasuredFont
}

interface Tally { value: string; count: number; nodes: string[] }
interface Gap { parentId: string; axis: 'x' | 'y'; between: [string, string]; gap: number }
interface Paint { parent: number | null; color: string; hasImage: boolean; hasOpacity: boolean }
interface NodeIndex { id: string; name: string | null; type: string | null; bounds: Box }
interface IndexRange { offset: number; limit: number }
type MeasureScope = { nodeIds: string[]; offset: number; summaryIndex?: IndexRange } | { styleRoot: string | null }

const round = (value: number) => Math.round(value * 100) / 100

function idList(value: unknown, label: string, limit: number): string[] {
  if (!Array.isArray(value) || !value.length || value.length > limit
    || !value.every(id => typeof id === 'string' && id.length) || new Set(value).size !== value.length) {
    throw new Error(`${label} must contain 1–${limit} distinct, non-empty node IDs.`)
  }
  return value
}

function frameContext(data: JsonObject, frameId: string) {
  const paths = new Map<string, JsonObject[]>()
  const duplicates = new Set<string>()
  for (const path of nodePaths(data)) {
    const id = path.at(-1)!.id
    if (typeof id !== 'string') continue
    if (paths.has(id)) duplicates.add(id)
    else paths.set(id, path)
  }
  const path = paths.get(frameId)
  if (!path) throw new Error(`Node ID not found: ${frameId}`)
  if (duplicates.has(frameId)) throw new Error(`Ambiguous node ID: ${frameId}`)
  const node = path.at(-1)!
  if (node.type !== 'frame') throw new Error(`${frameId} is not a frame.`)
  const rootId = path.find(ancestor => ancestor.type !== 'page')?.id
  if (typeof rootId !== 'string' || !rootId || duplicates.has(rootId)) throw new Error(`Frame ${frameId} has no unique enclosing canvas root.`)
  const variants = new Map<string, string>()
  for (const [index, ancestor] of path.entries()) {
    const branch = path[index + 1]?.id
    if (ancestor.type === 'variants' && typeof ancestor.id === 'string' && typeof branch === 'string') variants.set(ancestor.id, branch)
  }
  return { rootId, variants, node }
}

// Executed in Chromium. Layout stays at the saved enclosing root so coordinates match the board.
function collectNodes({ id, scope, limit, groupOpacityIds }: { id: string; scope: MeasureScope; limit: number; groupOpacityIds: string[] }) {
  const stage = document.getElementById('stage')
  if (!stage) return { unavailable: 'The preview stage is missing.' }
  const selector = (value: string) => `[data-pen-node-id="${CSS.escape(value)}"]`
  const matches = stage.querySelectorAll<HTMLElement>(selector(id))
  if (matches.length !== 1) {
    return { unavailable: matches.length ? 'Frame resolved to multiple elements.' : 'Frame is hidden or absent from this preview.' }
  }
  const frame = matches[0]!
  const origin = frame.getBoundingClientRect()
  if (origin.width <= 0 || origin.height <= 0) return { unavailable: 'Frame has no visible area.' }
  const round = (value: number) => Math.round(value * 100) / 100
  const annotated = '[data-pen-node-id]'
  const wanted = 'nodeIds' in scope && scope.nodeIds.length ? new Set(scope.nodeIds) : null
  const styleRoot = 'styleRoot' in scope ? scope.styleRoot : null
  const reportRoot = styleRoot === null || styleRoot === id ? frame : frame.querySelector<HTMLElement>(selector(styleRoot))
  if (!reportRoot) return { unavailable: `Node ${styleRoot} was not rendered inside frame ${id}.` }
  const elements = [reportRoot, ...reportRoot.querySelectorAll<HTMLElement>(annotated)]
  const groupsWithOpacity = new Set(groupOpacityIds)

  const styles = new WeakMap<Element, CSSStyleDeclaration>()
  const boxes = new WeakMap<Element, DOMRect>()
  boxes.set(frame, origin)
  const styleOf = (element: Element) => {
    let style = styles.get(element)
    if (!style) { style = getComputedStyle(element); styles.set(element, style) }
    return style
  }
  const boxOf = (element: Element) => {
    let box = boxes.get(element)
    if (!box) { box = element.getBoundingClientRect(); boxes.set(element, box) }
    return box
  }
  const boundsOf = (rect: DOMRect): Box => ({
    x: round(rect.x - origin.x), y: round(rect.y - origin.y), width: round(rect.width), height: round(rect.height),
  })
  const summaryIndex = 'nodeIds' in scope ? scope.summaryIndex : undefined
  const index: NodeIndex[] = !summaryIndex || summaryIndex.offset >= elements.length ? []
    : elements.slice(summaryIndex.offset, summaryIndex.offset + summaryIndex.limit).map(element => ({
      id: element.dataset.penNodeId || id, name: null, type: element.dataset.penType ?? null, bounds: boundsOf(boxOf(element)),
    }))

  const nodes: MeasuredNode[] = []
  const pair = 'nodeIds' in scope && scope.nodeIds.length === 2 ? new Map<string, Box>() : null
  const selected = new Map<Element, MeasuredNode>()
  const ancestors: number[][] = []
  const backgroundIndices: (number | null)[] = []
  const paints: Paint[] = []
  const paintIndices = new WeakMap<Element, number>()
  const siblings = new Map<Element, number>()
  let nodesOmitted = 0
  for (const [order, element] of elements.entries()) {
    const nodeId = element.dataset.penNodeId || id
    if (wanted && !wanted.has(nodeId)) continue
    if (pair) {
      const rect = boxOf(element)
      pair.set(nodeId, { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height })
    }
    if ('nodeIds' in scope && order < scope.offset) { nodesOmitted += 1; continue }
    if (nodes.length >= limit) { nodesOmitted += 1; continue }
    const rect = boxOf(element)
    const css = styleOf(element)
    const parents: HTMLElement[] = []
    for (let parent = element.parentElement?.closest<HTMLElement>(annotated); parent; parent = parent.parentElement?.closest<HTMLElement>(annotated)) {
      parents.push(parent)
    }
    const parent = parents[0]
    const node: MeasuredNode = {
      id: nodeId, name: null, type: element.dataset.penType ?? null, parentId: parent?.dataset.penNodeId ?? null,
      depth: parents.length, order, paintOrder: order, position: css.position,
      zIndex: css.zIndex === 'auto' ? 0 : Number(css.zIndex) || 0,
      display: css.display, overflow: css.overflow,
      bounds: boundsOf(rect),
    }
    if (!summaryIndex) {
      if (css.display.includes('flex')) node.flexDirection = css.flexDirection
      if ((css.display.includes('flex') || css.display.includes('grid')) && css.gap !== 'normal' && css.gap !== '0px') node.gap = css.gap
      if (css.padding !== '0px') node.padding = css.padding
      if (css.backgroundColor !== 'rgba(0, 0, 0, 0)') node.backgroundColor = css.backgroundColor
      if (css.backgroundImage !== 'none') node.backgroundImage = css.backgroundImage.includes('url(') ? 'image' : css.backgroundImage.slice(0, 512)
      if (css.borderRadius !== '0px') node.borderRadius = css.borderRadius
      if (css.borderWidth !== '0px') { node.borderWidth = css.borderWidth; node.borderColor = css.borderColor }
      if (css.boxShadow !== 'none') node.boxShadow = css.boxShadow.slice(0, 512)
      if (css.opacity !== '1') node.opacity = css.opacity
      if (css.visibility !== 'visible') node.visibility = css.visibility
    }
    for (const ancestor of parents) {
      if (!['hidden', 'clip'].includes(styleOf(ancestor).overflow)) continue
      const box = boxOf(ancestor)
      const over = Object.entries({
        left: box.left - rect.left, right: rect.right - box.right, top: box.top - rect.top, bottom: rect.bottom - box.bottom,
      }).filter(([, distance]) => distance > 1).map(([side, distance]) => [side, round(distance)] as const)
      if (over.length) { node.clippedBy = ancestor.dataset.penNodeId; node.overhang = Object.fromEntries(over); break }
    }
    if (!summaryIndex && element.dataset.penType === 'text') {
      node.color = css.color
      node.text = (element.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 240)
      node.font = { family: css.fontFamily.slice(0, 384), size: css.fontSize, weight: css.fontWeight,
        style: css.fontStyle, lineHeight: css.lineHeight, letterSpacing: css.letterSpacing }
      element.dataset.measureFont = String(nodes.length)
    }
    if ('nodeIds' in scope) {
      ancestors.push(parents.flatMap(ancestor => {
        const measured = selected.get(ancestor)
        return measured ? [measured.order] : []
      }))
      selected.set(element, node)
      if (parent && node.bounds.width > 0 && node.bounds.height > 0 && css.position !== 'absolute' && css.position !== 'fixed') {
        siblings.set(parent, (siblings.get(parent) ?? 0) + 1)
      }
    } else if (node.font) {
      // Share the paint chain among text nodes, including ancestors outside the requested report.
      const unmeasured: HTMLElement[] = []
      let ancestor: HTMLElement | null = element
      while (ancestor && ancestor !== stage && !paintIndices.has(ancestor)) {
        unmeasured.push(ancestor)
        ancestor = ancestor.parentElement
      }
      let index = ancestor ? paintIndices.get(ancestor) ?? null : null
      for (const layer of unmeasured.reverse()) {
        const style = styleOf(layer)
        const savedId = layer.dataset.penNodeId ?? ''
        // The group renderer has no CSS opacity, even if the saved group declares it.
        const groupOpacity = layer.dataset.penType === 'group'
          && (groupsWithOpacity.has(savedId) || groupsWithOpacity.has(savedId.slice(savedId.lastIndexOf('/') + 1)))
        paints.push({ parent: index, color: style.backgroundColor, hasImage: style.backgroundImage !== 'none',
          hasOpacity: style.opacity !== '1' || groupOpacity })
        index = paints.length - 1
        paintIndices.set(layer, index)
      }
      backgroundIndices[nodes.length] = index
    }
    nodes.push(node)
  }

  const gaps: Gap[] = []
  let gapCount = 0
  for (const [parent, count] of siblings) {
    if (count < 2) continue
    const css = styleOf(parent)
    const axis = css.display.includes('flex') && css.flexDirection.startsWith('row') ? 'x' : 'y'
    const children: { selected?: MeasuredNode; start: number; end: number }[] = []
    for (const child of parent.children) {
      if (!child.hasAttribute('data-pen-node-id')) continue
      const position = styleOf(child).position
      if (position === 'absolute' || position === 'fixed') continue
      const box = boxOf(child)
      const width = round(box.width), height = round(box.height)
      if (width <= 0 || height <= 0) continue
      const start = axis === 'x' ? round(box.x - origin.x) : round(box.y - origin.y)
      children.push({ selected: selected.get(child), start, end: start + (axis === 'x' ? width : height) })
    }
    children.sort((a, b) => a.start - b.start)
    for (let index = 1; index < children.length; index += 1) {
      const previous = children[index - 1]!, next = children[index]!
      const gap = round(next.start - previous.end)
      if (previous.selected && next.selected && gap > 0.5) {
        gapCount += 1
        if (gaps.length < 80) gaps.push({ parentId: next.selected.parentId!, axis, between: [previous.selected.id, next.selected.id], gap })
      }
    }
  }
  // Inside one stacking context paint follows z-index, then document order.
  ;[...nodes].sort((a, b) => a.zIndex - b.zIndex || a.order - b.order).forEach((node, index) => { node.paintOrder = index })
  const size: Size = [round(origin.width), round(origin.height)]
  const pairBounds = pair && 'nodeIds' in scope ? scope.nodeIds.map(nodeId => pair.get(nodeId) ?? null) : []
  return { size, nodes, index, nodesTotal: elements.length, nodesOmitted, gaps, gapCount, ancestors, paints, backgroundIndices, pairBounds }
}

async function platformFonts(session: CDPSession, nodes: MeasuredNode[]) {
  const { root } = await session.send('DOM.getDocument', { depth: 0 })
  let looked = 0
  for (const [index, node] of nodes.entries()) {
    if (!node.font || looked >= FONT_LIMIT) continue
    looked += 1
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: `[data-measure-font="${index}"]` })
    if (!nodeId) continue
    const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
    node.font.renderedFonts = fonts.filter(font => font.glyphCount > 0).slice(0, 8)
      .map(font => ({ family: font.familyName, postScriptName: font.postScriptName }))
  }
}

async function measureNodes(root: string, options: { file: string; data: JsonObject; frameId: string; scope: MeasureScope; limit: number }, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const { file, data, frameId, scope, limit } = options
  const context = frameContext(data, frameId)
  const saved = new Map<string, { name: string | null; type: string | null }>()
  const groupOpacityIds: string[] = []
  for (const path of nodePaths(data)) {
    const node = path.at(-1)!
    if (typeof node.id !== 'string' || saved.has(node.id)) continue
    saved.set(node.id, { name: typeof node.name === 'string' ? node.name : null, type: typeof node.type === 'string' ? node.type : null })
    if ('styleRoot' in scope && node.type === 'group' && node.opacity != null && Number(node.opacity) !== 1) groupOpacityIds.push(node.id)
  }
  const chrome = await findChrome()
  if (!chrome) throw new Error('Measurement requires a local Chrome or Chromium installation.')
  const observed = new ObservedResources()
  const { html } = renderHtml(root, data, file, {
    id: context.rootId, annotateNodes: true, variantSelections: context.variants, onResource: observed.observe, extraCss: MEASURE_CSS,
    imageUrl(url, directory) {
      try { return assetUrl(url, directory, observed.observe) } catch { return MISSING_IMAGE }
    },
  })
  const helper = await browserHelper(root)
  const measured = await helper.withReviewPage(chrome, 1, async page => {
    signal?.throwIfAborted()
    await page.setContent(html, { waitUntil: 'load', timeout: 14000 })
    await page.evaluate(async () => { await document.fonts.ready })
    const result = await page.evaluate(collectNodes, { id: frameId, scope, limit, groupOpacityIds })
    if ('unavailable' in result) throw new Error(result.unavailable)
    if (result.nodes.some(node => node.font)) {
      const session = await page.context().newCDPSession(page)
      await session.send('DOM.enable')
      await session.send('CSS.enable')
      await platformFonts(session, result.nodes)
    }
    return result
  }, signal)
  const named = <T extends NodeIndex>(node: T): T => {
    const resolved = saved.get(node.id)
    const source = resolved ?? saved.get(node.id.slice(node.id.lastIndexOf('/') + 1))
    return { ...node, name: source?.name ?? null, type: resolved?.type ?? node.type }
  }
  return {
    frame: { id: frameId, name: typeof context.node.name === 'string' ? context.node.name : null, width: measured.size[0], height: measured.size[1] },
    ...measured, nodes: measured.nodes.map(named), index: measured.index.map(named),
  }
}

function relations(nodes: MeasuredNode[], gaps: Gap[], gapCount: number, ancestors: number[][]) {
  const visible = nodes.map((node, index) => ({ node, ancestors: new Set(ancestors[index]) }))
    .filter(({ node }) => node.bounds.width > 0 && node.bounds.height > 0)

  const overlaps: { a: string; b: string; above: string; area: number; coverage: number; box: Box }[] = []
  let overlapCount = 0
  const contains = (outer: Box, inner: Box) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5
    && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5
  let containedPairs = 0
  for (let left = 0; left < visible.length; left += 1) {
    for (let right = left + 1; right < visible.length; right += 1) {
      const { node: a } = visible[left]!, { node: b, ancestors: bAncestors } = visible[right]!
      // A reported ancestor always precedes the descendant in document order.
      if (bAncestors.has(a.order)) continue
      const x = Math.max(a.bounds.x, b.bounds.x), y = Math.max(a.bounds.y, b.bounds.y)
      const width = Math.min(a.bounds.x + a.bounds.width, b.bounds.x + b.bounds.width) - x
      const height = Math.min(a.bounds.y + a.bounds.height, b.bounds.y + b.bounds.height) - y
      if (width <= 1 || height <= 1) continue
      const coverage = round((width * height) / Math.min(a.bounds.width * a.bounds.height, b.bounds.width * b.bounds.height))
      if (coverage < 0.05) continue
      // Stacked layers that sit inside one another are ordinary painting, not a collision.
      if (contains(a.bounds, b.bounds) || contains(b.bounds, a.bounds)) { containedPairs += 1; continue }
      overlapCount += 1
      overlaps.push({ a: a.id, b: b.id, above: a.paintOrder > b.paintOrder ? a.id : b.id, area: round(width * height), coverage,
        box: { x: round(x), y: round(y), width: round(width), height: round(height) } })
      if (overlaps.length === 120) {
        overlaps.sort((first, second) => second.area - first.area)
        overlaps.length = 60
      }
    }
  }
  overlaps.sort((first, second) => second.area - first.area)

  const alignments: { axis: string; value: number; count: number; nodes: string[] }[] = []
  const axes: [string, (node: MeasuredNode) => number][] = [
    ['left', node => node.bounds.x], ['centerX', node => node.bounds.x + node.bounds.width / 2], ['right', node => node.bounds.x + node.bounds.width],
    ['top', node => node.bounds.y], ['centerY', node => node.bounds.y + node.bounds.height / 2], ['bottom', node => node.bounds.y + node.bounds.height],
  ]
  for (const [axis, valueOf] of axes) {
    const entries = visible.map(({ node }) => ({ id: node.id, value: valueOf(node) })).sort((a, b) => a.value - b.value)
    let start = 0
    for (let index = 1; index <= entries.length; index += 1) {
      if (index !== entries.length && entries[index]!.value - entries[start]!.value <= 1) continue
      const group = entries.slice(start, index)
      start = index
      if (group.length > 1) alignments.push({ axis, value: round(group[0]!.value), count: group.length, nodes: group.slice(0, 12).map(entry => entry.id) })
    }
  }
  alignments.sort((first, second) => second.count - first.count)

  const clipped = nodes.filter(node => node.clippedBy).map(node => ({ id: node.id, by: node.clippedBy!, overhang: node.overhang! }))
  return {
    gaps, overlaps: overlaps.slice(0, 60), alignments: alignments.slice(0, 40), clipped: clipped.slice(0, 60),
    counts: { gaps: gapCount, overlaps: overlapCount, containedPairs, alignments: alignments.length, clipped: clipped.length },
  }
}

function parseColor(value: string): Rgba | null {
  const match = /^rgba?\(([^)]*)\)$/u.exec(value.trim())
  if (!match) return null
  const parts = match[1]!.split(/[\s,/]+/u).filter(Boolean)
  if (parts.length < 3) return null
  const channel = (text: string) => text.endsWith('%') ? Number(text.slice(0, -1)) * 2.55 : Number(text)
  const alpha = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? Number(parts[3].slice(0, -1)) / 100 : Number(parts[3])
  const rgb = parts.slice(0, 3).map(channel)
  if (rgb.some(item => !Number.isFinite(item)) || !Number.isFinite(alpha)) return null
  return [rgb[0]!, rgb[1]!, rgb[2]!, Math.min(1, Math.max(0, alpha))]
}

function formatColor([red, green, blue, alpha]: Rgba): string {
  if (alpha >= 1) return '#' + [red, green, blue].map(channel => Math.round(channel).toString(16).padStart(2, '0')).join('')
  return `rgba(${Math.round(red)}, ${Math.round(green)}, ${Math.round(blue)}, ${round(alpha)})`
}

function normalizeColor(value: string): string {
  const parsed = parseColor(value)
  return parsed ? formatColor(parsed) : value
}

function luminance([red, green, blue]: Rgba): number {
  const channel = (value: number) => {
    const scaled = value / 255
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue)
}

function contrastRatio(first: Rgba, second: Rgba): number {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a)
  return (light! + 0.05) / (dark! + 0.05)
}

function blend(top: Rgba, bottom: Rgba): Rgba {
  return [top[0] * top[3] + bottom[0] * (1 - top[3]), top[1] * top[3] + bottom[1] * (1 - top[3]), top[2] * top[3] + bottom[2] * (1 - top[3]), 1]
}

function compositeBackgrounds(paints: Paint[]) {
  const canvas: Rgba = [255, 255, 255, 1]
  const backgrounds: { color: Rgba | null; hasOpacity: boolean }[] = []
  for (const layer of paints) {
    const parent = layer.parent === null ? undefined : backgrounds[layer.parent]!
    const hasOpacity = layer.hasOpacity || (parent?.hasOpacity ?? false)
    let color: Rgba | null = null
    if (!hasOpacity && !layer.hasImage) {
      const fill = parseColor(layer.color)
      const behind = parent ? parent.color : canvas
      if (fill) color = fill[3] === 1 ? fill : behind && blend(fill, behind)
    }
    backgrounds.push({ color, hasOpacity })
  }
  return backgrounds
}

function tally(entries: Iterable<[string, string]>, cap = 8): Tally[] {
  const map = new Map<string, { count: number; nodes: string[] }>()
  for (const [value, id] of entries) {
    const item = map.get(value) ?? { count: 0, nodes: [] }
    item.count += 1
    if (item.nodes.length < cap) item.nodes.push(id)
    map.set(value, item)
  }
  return [...map.entries()].map(([value, item]) => ({ value, count: item.count, nodes: item.nodes }))
    .sort((first, second) => second.count - first.count || (first.value < second.value ? -1 : 1))
}

function styleReport(nodes: MeasuredNode[], paints: Paint[], backgroundIndices: (number | null)[], budget = FULL_BUDGET) {
  const failures: { id: string; color: string; background: string; ratio: number; required: number; large: boolean }[] = []
  let checked = 0
  let unknown = 0
  let worst = Infinity
  const backgrounds = compositeBackgrounds(paints)
  for (const [index, node] of nodes.entries()) {
    if (!node.font || !node.color) continue
    const paintIndex = backgroundIndices[index]
    const background = paintIndex == null ? null : backgrounds[paintIndex]?.color
    const foreground = parseColor(node.color)
    if (!background || !foreground) { unknown += 1; continue }
    checked += 1
    const ratio = contrastRatio(blend(foreground, background), background)
    const size = Number.parseFloat(node.font.size) || 0
    const large = size >= 24 || (size >= 18.66 && (Number(node.font.weight) || 400) >= 700)
    const required = large ? 3 : 4.5
    // Preserve precision when rounding would make a failing result look like a pass.
    const rounded = round(ratio)
    const reported = ratio < required && rounded === required ? ratio : rounded
    worst = Math.min(worst, reported)
    if (ratio < required) failures.push({ id: node.id, color: normalizeColor(node.color),
      background: formatColor(background), ratio: reported, required, large })
  }
  failures.sort((first, second) => first.ratio - second.ratio)

  const entriesOf = (pick: (node: MeasuredNode) => string | undefined) =>
    nodes.map(node => [pick(node), node.id] as [string | undefined, string]).filter(([value]) => value !== undefined) as [string, string][]
  const textEntries = entriesOf(node => node.color && normalizeColor(node.color))
  const fillEntries = entriesOf(node => node.backgroundColor && normalizeColor(node.backgroundColor))
  const borderEntries = entriesOf(node => node.borderColor && node.borderWidth && normalizeColor(node.borderColor))
  const radiusEntries = entriesOf(node => node.borderRadius)
  const shadowEntries = entriesOf(node => node.boxShadow)
  const gapEntries = entriesOf(node => node.gap)
  const paddingEntries = entriesOf(node => node.padding)

  const fontsAt = (samples: number) => {
    const fontMap = new Map<string, { family: string; size: string; weight: string; lineHeight: string; letterSpacing: string
      count: number; nodes: string[]; rendered: Set<string> }>()
    for (const node of nodes) {
      if (!node.font) continue
      const { family, size, weight, lineHeight, letterSpacing, renderedFonts } = node.font
      const key = [family, size, weight, lineHeight, letterSpacing].join('|')
      // The declared fallback chain repeats across entries and stays available per node in measure_frame.
      const item = fontMap.get(key) ?? { family: family.split(',')[0]!.trim().replace(/^["']|["']$/gu, ''),
        size, weight, lineHeight, letterSpacing, count: 0, nodes: [], rendered: new Set<string>() }
      item.count += 1
      if (item.nodes.length < samples) item.nodes.push(node.id)
      for (const font of renderedFonts ?? []) item.rendered.add(font.family)
      fontMap.set(key, item)
    }
    return [...fontMap.values()].map(({ rendered, ...item }) => ({ ...item, renderedFonts: [...rendered].slice(0, 2) }))
      .sort((first, second) => second.count - first.count)
  }

  // A frame with hundreds of distinct values cannot fit one page, so trade entries and samples for the most used ones.
  const build = (entries: number, samples: number) => {
    const cut = <T>(items: T[]) => ({ items: items.slice(0, entries), total: items.length, omitted: Math.max(0, items.length - entries) })
    const text = cut(tally(textEntries, samples))
    const fill = cut(tally(fillEntries, samples))
    const border = cut(tally(borderEntries, samples))
    const radii = cut(tally(radiusEntries, samples))
    const shadows = cut(tally(shadowEntries, samples))
    const gap = cut(tally(gapEntries, samples))
    const padding = cut(tally(paddingEntries, samples))
    const fonts = cut(fontsAt(samples))
    return {
      body: {
        colors: { text: text.items, fill: fill.items, border: border.items },
        fonts: fonts.items,
        radii: radii.items,
        shadows: shadows.items,
        spacing: { gap: gap.items, padding: padding.items },
        contrast: { checked, unknown, failingCount: failures.length, failing: failures.slice(0, CONTRAST_SAMPLE), worst: checked ? worst : null },
      },
      counts: {
        colors: { text: text.total, fill: fill.total, border: border.total },
        fonts: fonts.total, radii: radii.total, shadows: shadows.total,
        spacing: { gap: gap.total, padding: padding.total },
      },
      omitted: {
        colors: text.omitted + fill.omitted + border.omitted, fonts: fonts.omitted, radii: radii.omitted, shadows: shadows.omitted,
        gap: gap.omitted, padding: padding.omitted, contrast: Math.max(0, failures.length - CONTRAST_SAMPLE),
      },
    }
  }
  let built = build(FULL_LEVELS[0]!.entries, FULL_LEVELS[0]!.samples)
  for (const level of FULL_LEVELS) {
    built = build(level.entries, level.samples)
    if (jsonLength(built.body) <= budget) break
  }
  const omitted = Object.fromEntries(Object.entries(built.omitted).filter(([, count]) => count > 0))
  return {
    ...built.body,
    counts: built.counts,
    ...(Object.keys(omitted).length && { omitted }),
    ...(jsonLength(built.body) > budget && { truncated: true }),
  }
}

async function loadTarget(args: JsonObject) {
  if (typeof args.file_path !== 'string') throw new Error('file_path must be an absolute .pen path.')
  if (typeof args.frame_id !== 'string' || !args.frame_id) throw new Error('frame_id must be a saved frame ID.')
  const expected = args.expected_revision
  if (expected !== undefined && expected !== null && (typeof expected !== 'string' || !revisionPattern.test(expected))) {
    throw new Error('expected_revision must be the inspected saved revision.')
  }
  const { file } = await designPath(args.file_path)
  const { data, revision } = await loadReferenceDocument(file)
  if (typeof expected === 'string' && revision !== expected) throw new RevisionConflict()
  return { file, data, revision, frameId: args.frame_id }
}

function requestedDetail(detail: unknown) {
  if (detail == null) return 'summary'
  if (detail !== 'summary' && detail !== 'full') throw new Error("detail must be 'summary' or 'full'.")
  return detail
}

function distanceBetween(between: [string, string], a: Box, b: Box) {
  const horizontal = Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width))
  const vertical = Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height))
  return {
    between, horizontal: round(horizontal), vertical: round(vertical),
    euclidean: round(Math.hypot(horizontal, vertical)),
    centerOffset: { x: round((b.x + b.width / 2) - (a.x + a.width / 2)), y: round((b.y + b.height / 2) - (a.y + a.height / 2)) },
  }
}

const jsonLength = (value: unknown) => JSON.stringify(value).length
const previewLabel = (value: string | null) => value !== null && value.length > 120 ? `${value.slice(0, 119).replace(/[\uD800-\uDBFF]$/u, '')}…` : value

// Favor at least one example from each populated category instead of filling
// the response with the first category on boards with thousands of matches.
function examples<T>(target: T[], source: readonly T[]) {
  return {
    length: source.length,
    append(index: number) { target.push(source[index]!) },
    remove() { target.pop() },
  }
}

function fillExamples(streams: ReturnType<typeof examples>[], hasRoom: () => boolean) {
  const depth = Math.max(0, ...streams.map(stream => stream.length))
  for (let index = 0; index < depth; index += 1) {
    for (const stream of streams) {
      if (index >= stream.length) continue
      stream.append(index)
      if (!hasRoom()) stream.remove()
    }
  }
}

const MEASURE_SCOPE = 'Chromium CSS preview of the saved frame. Bounds are CSS pixels relative to the frame origin. Order is document order and paintOrder adds z-index. Relations include gaps between consecutive in-flow siblings in the rendered layout, overlaps between non-nested layers that are not merely stacked inside one another, shared edges within 1px, and layers clipped by an ancestor.'
const DISTANCE_SCOPE = 'Distance is between axis-aligned bounds in CSS pixels. Axis clearances are non-negative and zero for touching or overlapping projections. centerOffset is second minus first (right/down positive).'
const STYLE_SCOPE = 'Chromium CSS preview of the saved frame. Colors are resolved computed values counted by role. Fonts list the primary family and the fonts Chromium actually used. WCAG 2.1 contrast composites text color and uniform fills, and each failure names its layer ID. Contrast is unknown where gradients, images, or layer opacity prevent determining the colors.'

export async function measureFrame(root: string, args: JsonObject, signal?: AbortSignal) {
  const { file, data, revision, frameId } = await loadTarget(args)
  const detail = requestedDetail(args.detail)
  const nodeIds = args.node_ids === undefined || args.node_ids === null ? [] : idList(args.node_ids, 'node_ids', 200)
  const summary = detail === 'summary' && !nodeIds.length
  const offset = args.offset == null ? 0 : Number(args.offset)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer.')
  if (offset && nodeIds.length) throw new Error('offset is only available without node_ids.')
  const requested = args.limit === undefined || args.limit === null ? summary ? SUMMARY_NODE_LIMIT : 300 : Math.floor(Number(args.limit))
  if (!Number.isFinite(requested) || requested < 1 || requested > NODE_LIMIT) throw new Error(`limit must be between 1 and ${NODE_LIMIT}.`)
  const scope: MeasureScope = { nodeIds, offset: summary ? 0 : offset, ...(summary && { summaryIndex: { offset, limit: requested } }) }
  const measured = await measureNodes(root, { file, data, frameId, scope, limit: summary ? NODE_LIMIT : requested }, signal)
  const report = relations(measured.nodes, measured.gaps, measured.gapCount, measured.ancestors)
  const base = {
    ok: true as const, engine: 'css-preview' as const, file, revision,
    frame: measured.frame, nodesTotal: measured.nodesTotal,
  }
  if (!summary) {
    const returnedIds = new Set(measured.nodes.map(node => node.id))
    const [first, second] = measured.pairBounds
    return { ...base, nodes: measured.nodes, nodesOmitted: measured.nodesOmitted,
      ...(nodeIds.length && { missing: nodeIds.filter(id => !returnedIds.has(id)) }),
      ...(first && second && { distance: distanceBetween([nodeIds[0]!, nodeIds[1]!], first, second) }),
      relations: report, scope: first && second ? `${MEASURE_SCOPE} ${DISTANCE_SCOPE}` : MEASURE_SCOPE,
    }
  }

  const samples = {
    counts: report.counts,
    gaps: [] as typeof report.gaps, overlaps: [] as typeof report.overlaps,
    alignments: [] as typeof report.alignments, clipped: [] as typeof report.clipped,
  }
  const result = {
    ...base, detail, frame: { ...base.frame, name: previewLabel(base.frame.name) },
    nodes: [] as NodeIndex[], nodesOmitted: measured.nodesTotal,
    page: { offset, limit: requested, nextOffset: null as number | null },
    relations: { ...samples, nodesConsidered: measured.nodes.length },
    scope: 'CSS pixels relative to the frame origin. Relations are representative samples and counts. Use page.nextOffset for more nodes or node_ids for complete styles.',
  }
  result.page.nextOffset = measured.nodesTotal
  const addNode = (item: NodeIndex) => {
    result.nodes.push({ ...item, name: previewLabel(item.name) })
    if (jsonLength(result) <= SUMMARY_BUDGET - 4) return true
    result.nodes.pop()
    return false
  }
  // Guarantee pagination progress before filling the relationship sample budget.
  if (measured.index[0] && !addNode(measured.index[0])) throw new Error('The next node ID does not fit the summary. Use detail: full with the same offset and limit: 1.')
  fillExamples([examples(samples.gaps, report.gaps), examples(samples.overlaps, report.overlaps),
    examples(samples.alignments, report.alignments), examples(samples.clipped, report.clipped)],
  () => jsonLength(samples) <= RELATIONS_BUDGET && jsonLength(result) <= SUMMARY_BUDGET - 4)
  for (const item of measured.index.slice(1)) if (!addNode(item)) break
  result.nodesOmitted -= result.nodes.length
  result.page.nextOffset = offset + result.nodes.length < measured.nodesTotal ? offset + result.nodes.length : null
  if (jsonLength(result) > SUMMARY_BUDGET) throw new Error('The frame identity does not fit the summary. Use detail: full.')
  return result
}

export async function inspectStyle(root: string, args: JsonObject, signal?: AbortSignal) {
  const { file, data, revision, frameId } = await loadTarget(args)
  const detail = requestedDetail(args.detail)
  const nodeId = args.node_id === undefined || args.node_id === null ? null : String(args.node_id)
  const measured = await measureNodes(root, { file, data, frameId, scope: { styleRoot: nodeId }, limit: NODE_LIMIT }, signal)
  const base = {
    ok: true as const, engine: 'css-preview' as const, file, revision,
    frame: measured.frame,
    target: { nodeId: nodeId ?? frameId, nodes: measured.nodes.length, nodesOmitted: measured.nodesOmitted },
  }
  const node = nodeId !== null ? measured.nodes[0] : undefined
  const wholeFrame = { ...base, frame: { ...base.frame, name: previewLabel(base.frame.name) }, scope: STYLE_SCOPE }
  const report = styleReport(measured.nodes, measured.paints, measured.backgroundIndices,
    FULL_RESULT_LIMIT - jsonLength(wholeFrame) - 200)
  if (detail === 'full' || (node && measured.nodes.length === 1)) {
    const full = { ...wholeFrame, ...report, ...(node && { node }) }
    if (jsonLength(full) > FULL_RESULT_LIMIT) throw new Error('This scope does not fit one page. Use node_id for a smaller subtree.')
    return full
  }

  const contrast = { ...report.contrast, failing: [] as typeof report.contrast.failing }
  const colors = { text: [] as Tally[], fill: [] as Tally[], border: [] as Tally[] }
  const spacing = { gap: [] as Tally[], padding: [] as Tally[] }
  const result = {
    ...base, detail, frame: { ...base.frame, name: previewLabel(base.frame.name) },
    colors, spacing, contrast, fonts: [] as typeof report.fonts, radii: [] as Tally[], shadows: [] as Tally[],
    counts: report.counts,
    scope: 'Computed CSS style samples and distinct counts. Contrast is unknown when gradients, images or opacity obscure a color. Use node_id or detail: full for details.',
  }
  const sample = <T extends { nodes: string[] }>(values: T[]) => values.map(item => ({ ...item, nodes: item.nodes.slice(0, 2) }))
  fillExamples([examples(contrast.failing, report.contrast.failing), examples(colors.text, sample(report.colors.text)),
    examples(colors.fill, sample(report.colors.fill)), examples(colors.border, sample(report.colors.border)),
    examples(result.fonts, sample(report.fonts)), examples(result.radii, sample(report.radii)), examples(result.shadows, sample(report.shadows)),
    examples(spacing.gap, sample(report.spacing.gap)), examples(spacing.padding, sample(report.spacing.padding))],
  () => jsonLength(result) <= SUMMARY_BUDGET)
  if (jsonLength(result) > SUMMARY_BUDGET) throw new Error('The frame identity does not fit the summary. Use detail: full.')
  return result
}
