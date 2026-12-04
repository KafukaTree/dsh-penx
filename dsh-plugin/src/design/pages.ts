import type { RenderDocument } from '../render/html/source'
import { childNodes, collectIds, DOC_VERSION, isObject, iterNodes, PAGE_VERSION, type JsonObject } from './document'

const PAGE_GAP = 32

function documentPages(data: JsonObject): JsonObject[] {
  const pages = childNodes(data)
  if (!pages.length || !pages.every((page): page is JsonObject => isObject(page) && page.type === 'page')) {
    throw new Error('A 2.26 document must contain one or more pages at its root.')
  }
  for (const page of pages) {
    if (page.children !== undefined && !Array.isArray(page.children)) throw new Error(`Page ${page.id} requires a children array.`)
    for (const descendant of iterNodes(page)) {
      if (descendant.type === 'page') throw new Error(`Page ${descendant.id} must be a direct child of the document.`)
    }
  }
  return pages
}

/** The older native engine measures group bounds, including rotated objects, text, and component instances. */
export function projectPageDocument(data: JsonObject): JsonObject {
  const pages = documentPages(data)
  const groups = pages.map(({ id, name, children }) => Array.isArray(children) && children.length
    ? { type: 'group', id, name, children }
    : { type: 'frame', id, name, layout: 'none', width: 1, height: 1 })
  const ids = collectIds(data)
  let id = 'penx-pages'
  while (ids.has(id)) id += '-'
  const canvas = { type: 'frame', id, layout: 'vertical', alignItems: 'start', gap: PAGE_GAP, children: groups }
  return { ...data, version: DOC_VERSION, children: [canvas] }
}

interface CanvasBounds { left: number; top: number; right: number; bottom: number }

function coordinate(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function union(bounds: CanvasBounds[]): CanvasBounds {
  if (!bounds.length) return { left: 0, top: 0, right: 1, bottom: 1 }
  return bounds.reduce((a, b) => ({
    left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
  }))
}

/** Lay out independent page coordinate spaces using the same component and variable scope as the CSS preview. */
export function layoutPageCanvases(data: JsonObject, pageId: string | undefined, document: RenderDocument) {
  if (data.version !== PAGE_VERSION) return undefined
  if (pageId && !childNodes(data).some(node => isObject(node) && node.type === 'page' && node.id === pageId)) return undefined
  const pages = documentPages(data).filter(page => !pageId || page.id === pageId)
  let autocrop = false

  function bounds(input: JsonObject): CanvasBounds | undefined {
    return document.withTheme(input.theme, () => {
      const node = document.resolveNode(input)
      if (node.enabled === false) return undefined
      const x = coordinate(node.x)
      const y = coordinate(node.y)
      if (node.type === 'ref') {
        return document.withInstance(node, bounds, reason => ({ left: x, top: y,
          right: x + (reason === 'missing' ? 80 : 60), bottom: y + (reason === 'missing' ? 40 : 30) }))
      }
      let local: CanvasBounds
      if (node.type === 'group') {
        local = union(childNodes(node).filter(isObject).map(bounds).filter((item): item is CanvasBounds => item !== undefined))
      } else {
        if (typeof node.height !== 'number') autocrop = true
        local = { left: 0, top: 0,
          right: typeof node.width === 'number' ? node.width : 800,
          bottom: typeof node.height === 'number' ? node.height : 2400 }
        if (typeof node.rotation === 'number' && node.rotation % 360) {
          const angle = -node.rotation * Math.PI / 180
          const dx = local.right * Math.cos(angle), dy = local.right * Math.sin(angle)
          const ex = -local.bottom * Math.sin(angle), ey = local.bottom * Math.cos(angle)
          local = { left: Math.floor(Math.min(0, dx, ex, dx + ex) + 1e-9), top: Math.floor(Math.min(0, dy, ey, dy + ey) + 1e-9),
            right: Math.ceil(Math.max(0, dx, ex, dx + ex) - 1e-9), bottom: Math.ceil(Math.max(0, dy, ey, dy + ey) - 1e-9) }
        }
      }
      return { left: x + local.left, top: y + local.top, right: x + local.right, bottom: y + local.bottom }
    })
  }

  const roots: JsonObject[] = []
  let width = 1
  let height = 0
  for (const page of pages) {
    const children = childNodes(page).filter(isObject)
    const box = union(children.map(bounds).filter((item): item is CanvasBounds => item !== undefined))
    if (height) height += PAGE_GAP
    for (const child of children) {
      const [x, y] = document.withTheme(child.theme, () => [coordinate(document.resolve(child.x)), coordinate(document.resolve(child.y))] as const)
      roots.push({ ...child, x: x - box.left, y: y - box.top + height })
    }
    width = Math.max(width, box.right - box.left)
    height += Math.max(1, box.bottom - box.top)
  }
  const size: [number, number] = [Math.ceil(width), Math.ceil(height)]
  return { roots, size, autocrop }
}
