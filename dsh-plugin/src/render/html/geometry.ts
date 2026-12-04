/**
 * Pure geometry and CSS helpers shared by the HTML renderer. Kept free of the
 * Renderer class so they can be unit tested on their own.
 */
import { childNodes, isObject, nodePaths, pythonTruthy, type JsonObject } from '../../mcp-document'

export function escapeHtml(value: unknown): string {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#x27;')
}

export function number(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return Number(value)
  if (typeof value !== 'string' || !value.trim()) return fallback
  const parsed = Number(value)
  return Number.isNaN(parsed) ? fallback : parsed
}

export function round(value: number): number {
  const lower = Math.floor(value)
  return value - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(value)
}

export function decimal(value: number, places: number): number {
  return Number(value.toFixed(places))
}

export function boxLength(value: unknown, padding = false): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'number') return `${value}px`
  if (Array.isArray(value) && (value.length === 4 || (padding && value.length === 2))) {
    return value.map(side => `${side}px`).join(' ')
  }
  return String(value)
}

export function color(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined
}

export function div(style: string[], inner = '', attributes = ''): string {
  // Double quotes and angle brackets in document properties must stay inside the attribute.
  const css = style.join(' ; ').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  return `<div style="${css}"${attributes}>${inner}</div>`
}

export function object(value: unknown): JsonObject {
  return isObject(value) ? value : {}
}

export function nodeChildren(node: JsonObject): JsonObject[] {
  return childNodes(node).filter(isObject)
}

export function findNode(data: JsonObject, id: unknown): JsonObject | undefined {
  for (const path of nodePaths(data)) {
    const node = path.at(-1)
    if (node?.id === id) return node
  }
}

export function position(node: JsonObject): string[] {
  if (node.layoutPosition !== 'absolute') {
    // A container in flex flow still owns the coordinate origin of its absolute children.
    return node.type === 'frame' || node.type === 'group' ? ['position: relative'] : []
  }
  const style = ['position: absolute']
  if (node.x != null) style.push(`left: ${number(node.x)}px`)
  if (node.y != null) style.push(`top: ${number(node.y)}px`)
  return style
}

export function transforms(node: JsonObject, anchorFlips = true): string[] {
  const style: string[] = []
  const rotation = -number(node.rotation)
  if (rotation) style.push(`transform: rotate(${rotation}deg)`, 'transform-origin: 0 0')
  const flips: string[] = []
  if (pythonTruthy(node.flipX)) flips.push('scaleX(-1)')
  if (pythonTruthy(node.flipY)) flips.push('scaleY(-1)')
  if (flips.length) {
    style.push(`transform: ${flips.join(' ')}`)
    if (anchorFlips) style.push('transform-origin: 0 0')
  }
  return style
}

// Match the CSS renderer's approximate path bounds, including its endpoint rules.
export function pathBounds(geometry: string): [number, number, number, number] | undefined {
  const commands = [...geometry.matchAll(/([MmLlHhVvCcSsQqTtAaZz])([^MmLlHhVvCcSsQqTtAaZz]*)/g)]
  let x = 0
  let y = 0
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const track = (px: number, py: number) => {
    minX = Math.min(minX, px)
    minY = Math.min(minY, py)
    maxX = Math.max(maxX, px)
    maxY = Math.max(maxY, py)
  }
  for (const [, command = 'M', source = ''] of commands) {
    const upper = command.toUpperCase()
    const relative = command !== upper
    const nums = (source.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? []).map(Number)
    if (upper === 'Z') continue
    if (upper === 'H' || upper === 'V') {
      for (const value of nums) {
        if (upper === 'H') x = relative ? x + value : value
        else y = relative ? y + value : value
        track(x, y)
      }
      continue
    }
    const step = upper === 'A' ? 7 : upper === 'C' ? 6 : 'QS'.includes(upper) ? 4 : 2
    for (let i = 0; i + step <= nums.length; i += step) {
      if (step === 4 || step === 6) track(nums[i]! + (relative ? x : 0), nums[i + 1]! + (relative ? y : 0))
      x = nums[i + step - 2]! + (relative ? x : 0)
      y = nums[i + step - 1]! + (relative ? y : 0)
      track(x, y)
      if (upper === 'A') break
    }
  }
  if (minX !== Infinity) return [minX, minY, maxX, maxY]
}
