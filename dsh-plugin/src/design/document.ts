import { randomInt } from 'node:crypto'
import { childNodes, isObject, nodePaths, pythonQuote, pythonTruthy, requireNodePath, type JsonObject } from '../mcp-document'

export { childNodes, isObject, pythonQuote, pythonTruthy, requireNodePath, type JsonObject }

export const DOC_VERSION = '2.25'
export const PAGE_VERSION = '2.26'
export const FILE_TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/iu
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
export const CONTAINER_TYPES = ['frame', 'group', 'variants'] as const

export function newDocument(): JsonObject {
  return { version: DOC_VERSION, children: [] }
}

export function newId(existing: ReadonlySet<string> = new Set(), length = 5): string {
  for (let attempt = 0; attempt < 200; attempt++) {
    let candidate = ''
    for (let index = 0; index < length; index++) candidate += ID_ALPHABET.charAt(randomInt(ID_ALPHABET.length))
    if (!existing.has(candidate)) return candidate
  }
  throw new Error('could not allocate a fresh id')
}

export function* walk(node: unknown): Generator<JsonObject> {
  if (!isObject(node)) return
  yield node
  for (const child of childNodes(node)) yield* walk(child)
}

export function* iterNodes(data: JsonObject): Generator<JsonObject> {
  for (const node of childNodes(data)) yield* walk(node)
}

export function collectIds(data: JsonObject): Set<string> {
  const ids = new Set<string>()
  for (const node of iterNodes(data)) {
    if (typeof node.id === 'string') ids.add(node.id)
  }
  return ids
}

export function findById(data: JsonObject, id: unknown): JsonObject | undefined {
  for (const node of iterNodes(data)) {
    if ((node.id ?? null) === (id ?? null)) return node
  }
}

export function requireNode(data: JsonObject, id: unknown): JsonObject {
  if (typeof id !== 'string' || !id) throw new Error('id must be a non-empty string')
  const node = findById(data, id)
  if (!node) throw new Error(`id not found: ${id}`)
  return node
}

export function parentOf(data: JsonObject, id: unknown): [JsonObject, number] | [null, null] {
  for (const path of nodePaths(data)) {
    const node = path.at(-1)!
    if ((node.id ?? null) !== (id ?? null)) continue
    const parent = path.at(-2)
    return parent ? [parent, childNodes(parent).indexOf(node)] : [null, null]
  }
  return [null, null]
}

const decimalDigit = /\p{Nd}/u

export function asciiDecimalDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, char => {
    if (char >= '0' && char <= '9') return char
    const code = char.codePointAt(0)!
    let start = code
    while (decimalDigit.test(String.fromCodePoint(start - 1))) start--
    return String((code - start) % 10)
  })
}

export function isLegacyDocument(data: JsonObject): boolean {
  if (typeof data.version !== 'string' || !data.version.startsWith('2.')) return false
  const minor = data.version.slice(2)
  return /^\p{Nd}+(?![\s\S])/u.test(minor) && Number(asciiDecimalDigits(minor)) < 25
}

export function canHaveChildren(node: JsonObject, legacy = false, paged = false): boolean {
  return CONTAINER_TYPES.some(type => type === node.type) || (legacy && node.type === 'ref') || (paged && node.type === 'page')
}

export function ownValue(data: JsonObject, key: string): unknown {
  return Object.hasOwn(data, key) ? data[key] : undefined
}

export function setOwn(data: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(data, key, { value, writable: true, enumerable: true, configurable: true })
}

export function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return pythonQuote(value)
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf'
    if (Object.is(value, -0)) return '-0.0'
    if (value !== 0 && Math.abs(value) < 1e-4) {
      const [digits, exponent] = value.toExponential().split('e-')
      return `${digits}e-${exponent!.padStart(2, '0')}`
    }
  }
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(', ')}]`
  if (isObject(value)) return `{${Object.entries(value).map(([key, property]) => `${pythonQuote(key)}: ${pythonRepr(property)}`).join(', ')}}`
  return String(value)
}

export function themeValues(data: JsonObject, theme: JsonObject = {}): JsonObject {
  const active = { ...theme }
  if (!isObject(data.themes)) return active
  for (const [axis, choices] of Object.entries(data.themes)) {
    if (!Object.hasOwn(active, axis)) {
      const choice = Array.isArray(choices) || typeof choices === 'string' ? choices[0] : undefined
      setOwn(active, axis, choice ?? null)
    }
  }
  return active
}

export function variableValue(data: JsonObject, name: string, theme?: JsonObject): unknown {
  if (!Object.hasOwn(data, 'variables')) data.variables = {}
  if (!isObject(data.variables)) return null
  const variable = ownValue(data.variables, name)
  if (!isObject(variable)) return null
  const { value } = variable
  if (!Array.isArray(value)) return value ?? null
  const active = themeValues(data, theme)
  let chosen: unknown = null
  for (const entry of value) {
    if (!isObject(entry)) continue
    const selector = isObject(entry.theme) ? entry.theme : {}
    if (Object.entries(selector).every(([axis, choice]) => (ownValue(active, axis) ?? null) === choice)) chosen = entry.value
  }
  const first = value[0]
  return chosen ?? (isObject(first) ? first.value ?? null : null)
}
