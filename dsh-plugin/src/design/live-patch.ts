import { isDeepStrictEqual } from 'node:util'
import { stripChildren } from '../mcp-document'
import { asciiDecimalDigits, childNodes, FILE_TOKEN, isObject, type JsonObject } from './document'

interface Location {
  node: JsonObject
  parentId: unknown
  index: number
}

function nodeLocations(data: JsonObject): Map<string, Location | null> {
  const locations = new Map<string, Location | null>()
  function visit(parent: JsonObject, parentId: unknown): void {
    for (const [index, node] of childNodes(parent).entries()) {
      if (!isObject(node)) continue
      const id = node.id ?? null
      if (typeof id === 'string') locations.set(id, locations.has(id) ? null : { node, parentId, index })
      visit(node, id)
    }
  }
  visit(data, null)
  return locations
}

export function changedTargets(before: JsonObject, after: JsonObject, operations: unknown, results: unknown[]): JsonObject {
  if (!Array.isArray(operations)) return {}
  const targets = new Map<string, { subtree: boolean; position: boolean }>()
  for (const [index, result] of results.entries()) {
    const operation = operations[index]
    if (index >= operations.length) break
    if (!isObject(operation) || !isObject(result)) return {}
    const { op, id } = result
    if (op === 'setvar') continue
    if (typeof id !== 'string' || !id) return {}
    let subtree = op === 'add' || op === 'delete'
    if (op === 'update') {
      const updates = isObject(operation.set) ? operation.set : {}
      const removals = Array.isArray(operation.unset) ? operation.unset : []
      if (Object.hasOwn(updates, 'id') ? updates.id !== id : removals.includes('id')) return {}
      subtree = Object.hasOwn(updates, 'children') || removals.includes('children')
    }
    const previous = targets.get(id)
    targets.set(id, {
      subtree: Boolean(previous?.subtree || subtree),
      position: Boolean(previous?.position || op === 'add' || op === 'delete' || op === 'move'),
    })
  }
  if (!targets.size) return {}

  const oldNodes = nodeLocations(before)
  const newNodes = nodeLocations(after)
  const changedNodes: (JsonObject | undefined)[] = []
  for (const [id, { subtree, position }] of targets) {
    const old = oldNodes.get(id)
    const current = newNodes.get(id)
    // Duplicate IDs have no unambiguous location.
    if (old === null || current === null) return {}
    const moved = position && (old?.index !== current?.index || !pythonEquals(old?.parentId, current?.parentId))
    const beforeNode = old && current && !subtree ? stripChildren(old.node) : old?.node
    const afterNode = old && current && !subtree ? stripChildren(current.node) : current?.node
    if (moved || !isDeepStrictEqual(beforeNode, afterNode)) changedNodes.push(current?.node)
  }
  const count = changedNodes.length
  const node = changedNodes[0]
  if (count === 1 && node) return { targetCount: 1, targetId: node.id, targetName: node.name ?? null }
  return count ? { targetCount: count } : {}
}

const FIELDS = new Set([
  'name', 'fill', 'stroke', 'strokeWidth', 'opacity', 'cornerRadius', 'enabled', 'clip',
  'x', 'y', 'width', 'height', 'rotation', 'content', 'fontSize', 'fontFamily', 'fontWeight',
  'lineHeight', 'letterSpacing', 'textAlign', 'textAlignVertical', 'textGrowth',
])
const PATH_PART = /[MmLlHhVvZz]|[-+]?(?:\p{Nd}+\.?\p{Nd}*|\.\p{Nd}+)(?:[Ee][-+]?\p{Nd}+)?|[\p{White_Space}\x1c-\x1f,]+/gu
const DECIMAL = /^([+-]?)([0-9]*)(?:\.([0-9]*))?(?:[Ee]([+-]?[0-9]+))?$/u
const SCALED_LIMIT = 10n ** 24n

function pythonEquals(old: unknown, current: unknown): boolean {
  if (old === current) return true
  if (Array.isArray(old) && Array.isArray(current)) {
    return old.length === current.length && old.every((entry, index) => pythonEquals(entry, current[index]))
  }
  if (isObject(old) && isObject(current)) {
    const keys = Object.keys(old)
    return keys.length === Object.keys(current).length
      && keys.every(key => Object.hasOwn(current, key) && pythonEquals(old[key], current[key]))
  }
  if (typeof old === 'boolean' && typeof current === 'number') return Number(old) === current
  return typeof old === 'number' && typeof current === 'boolean' && old === Number(current)
}

export function propertyUpdates(before: unknown, after: unknown): JsonObject[] | null {
  const updates: JsonObject[] = []
  function compare(old: unknown, current: unknown, root = false): boolean {
    if (!isObject(old) || !isObject(current) || Object.keys(old).some(key => !Object.hasOwn(current, key))) return false
    const changes = Object.entries(current).filter(([key, value]) => key !== 'children'
      && (!Object.hasOwn(old, key) || !pythonEquals(old[key], value)))
    if (changes.length) {
      const id = old.id
      if (root || typeof id !== 'string' || !id || id.includes('/') || changes.some(([key]) => !FIELDS.has(key))) return false
      updates.push({ id, set: Object.fromEntries(changes) })
    }
    const contained = Object.hasOwn(old, 'children')
    if (contained !== Object.hasOwn(current, 'children')) return false
    if (!contained) return true
    const previous = old.children
    const children = current.children
    return Array.isArray(previous) && Array.isArray(children) && previous.length === children.length
      && previous.every((child, index) => compare(child, children[index]))
  }
  if (!compare(before, after, true) || updates.length > 100) return null
  // Python's JSON encoder spaces structural separators. Those bytes count towards the patch limit.
  const encoded = JSON.stringify(updates).replace(/"(?:[^"\\]|\\[\s\S])*"|[:,]/gu, token => token.length === 1 ? `${token} ` : token)
  return Buffer.byteLength(encoded) <= 24_000 ? updates : null
}

function scaledDecimal(token: string): bigint | null {
  if ([...token].length > 20) return null
  const match = DECIMAL.exec(asciiDecimalDigits(token))
  if (!match) return null
  const [, sign, integral = '', fraction = '', exponent = '0'] = match
  if (!integral && !fraction) return null
  const scale = Number(exponent) - fraction.length + 15
  if (scale < 0 || Math.abs(Number(exponent)) >= 1e18) return null
  const coefficient = BigInt(integral + fraction)
  if (!coefficient) return 0n
  if (scale > 24) return null
  const value = coefficient * (10n ** BigInt(scale))
  if (value > SCALED_LIMIT) return null
  return sign === '-' ? -value : value
}

function linearPath(geometry: unknown): (['M' | 'L', bigint, bigint] | ['Z'])[] | null {
  if (typeof geometry !== 'string' || [...geometry].length > 16_000) return null
  const tokens = geometry.match(PATH_PART)
  if (!tokens || tokens.join('') !== geometry) return null
  const parts = tokens.filter(token => !/^[\p{White_Space}\x1c-\x1f,]+$/u.test(token))
  if (parts[0] !== 'M' && parts[0] !== 'm') return null
  const segments: (['M' | 'L', bigint, bigint] | ['Z'])[] = []
  let x = 0n
  let y = 0n
  let startX = x
  let startY = y
  let command = ''
  let index = 0
  while (index < parts.length) {
    if (/^[MmLlHhVvZz]$/u.test(parts[index]!)) command = parts[index++]!
    const kind = command.toUpperCase()
    if (kind === 'Z') {
      segments.push(['Z'])
      x = startX
      y = startY
      command = ''
      continue
    }
    if (!command) return null
    const first = scaledDecimal(parts[index++] ?? '')
    if (first === null) return null
    const relative = command !== kind
    if (kind === 'H') x = relative ? x + first : first
    else if (kind === 'V') y = relative ? y + first : first
    else {
      const second = scaledDecimal(parts[index++] ?? '')
      if (second === null) return null
      x = relative ? x + first : first
      y = relative ? y + second : second
    }
    if (kind === 'M') {
      startX = x
      startY = y
      command = relative ? 'l' : 'L'
    }
    segments.push([kind === 'M' ? 'M' : 'L', x, y])
  }
  return segments
}

export function editorMatches(expected: JsonObject, actual: unknown): boolean {
  if (!isObject(actual)) return false
  let current = actual
  if (!Object.hasOwn(expected, 'fileToken') && typeof current.fileToken === 'string' && FILE_TOKEN.test(current.fileToken)) {
    const { fileToken: _token, ...rest } = current
    current = rest
  }
  function compare(old: unknown, current: unknown): boolean {
    if (isObject(old) && isObject(current)) {
      const omitWeight = old.type === 'text' && !Object.hasOwn(old, 'fontWeight') && current.fontWeight === 'normal'
      const keys = Object.keys(current).filter(key => !omitWeight || key !== 'fontWeight')
      if (Object.keys(old).length !== keys.length) return false
      return keys.every(key => {
        if (!Object.hasOwn(old, key)) return false
        if (key === 'geometry' && old.type === 'path' && current.type === 'path' && old.geometry !== current.geometry) {
          const path = linearPath(old.geometry)
          if (path && isDeepStrictEqual(path, linearPath(current.geometry))) return true
        }
        return compare(old[key], current[key])
      })
    }
    if (Array.isArray(old) && Array.isArray(current)) {
      return old.length === current.length && old.every((entry, index) => compare(entry, current[index]))
    }
    return old === current
  }
  return compare(expected, current)
}
