import {
  canHaveChildren, childNodes, collectIds, findById, isLegacyDocument, isObject, newId, pythonRepr,
  PAGE_VERSION, pythonTruthy, requireNode, requireNodePath, setOwn, walk, type JsonObject,
} from './document'

const ALIAS_NAME = /^[a-zA-Z_][a-zA-Z0-9_-]*(?![\s\S])/u
const VARIABLE_TYPES = ['string', 'number', 'color', 'boolean']

type Aliases = Map<string, unknown>

export class BatchError extends Error {
  constructor(readonly number: number, readonly operation: unknown, reason: string) {
    const kind = typeof operation === 'string' ? operation : pythonRepr(operation)
    super(`operation ${number} (${kind}): ${reason}`)
    this.name = 'BatchError'
  }
}

function resolveId(data: JsonObject, value: unknown, aliases: Aliases): unknown {
  if (typeof value === 'string' && value.startsWith('@')) {
    const alias = value.slice(1)
    if (aliases.has(alias)) return aliases.get(alias)
    if (!findById(data, value)) throw new Error(`unknown alias ${value}; define it with 'as' on an earlier add`)
  }
  return value ?? null
}

function resolveRefs(data: JsonObject, node: unknown, aliases: Aliases): unknown {
  if (!isObject(node)) return node
  const result = { ...node }
  if (node.type === 'ref' && Object.hasOwn(node, 'ref')) result.ref = resolveId(data, node.ref, aliases)
  if (Array.isArray(node.children)) result.children = node.children.map(child => resolveRefs(data, child, aliases))
  return result
}

function container(data: JsonObject, id: unknown): JsonObject {
  const parent = id === null ? data : requireNode(data, id)
  const paged = data.version === PAGE_VERSION
  if (id !== null && !canHaveChildren(parent, isLegacyDocument(data), paged)) {
    throw new Error(`parent ${id} must be a ${paged ? 'page, frame, group, or variants' : 'frame, group, or variants'} node`)
  }
  if (id !== null && parent.type === 'page' && !childNodes(data).includes(parent)) {
    throw new Error(`page ${id} must be a direct child of the document`)
  }
  if (Object.hasOwn(parent, 'children') && !Array.isArray(parent.children)) {
    throw new Error(`children must be an array on ${id ?? 'the document'}`)
  }
  return parent
}

function ensureChildren(parent: JsonObject): unknown[] {
  if (Array.isArray(parent.children)) return parent.children
  const children: unknown[] = []
  parent.children = children
  return children
}

function assignIds(node: unknown, existing: Set<string>): asserts node is JsonObject {
  if (!isObject(node)) throw new Error('node and its children must be JSON objects')
  if (!Object.hasOwn(node, 'id')) node.id = newId(existing)
  const id = node.id
  if (typeof id !== 'string' || !id || id.includes('/')) throw new Error(`invalid node id: ${pythonRepr(id)}`)
  if (existing.has(id)) throw new Error(`duplicate node id: ${id}`)
  existing.add(id)
  for (const child of childNodes(node)) assignIds(child, existing)
}

function setVariable(data: JsonObject, operation: JsonObject): JsonObject {
  const { name, value } = operation
  if (typeof name !== 'string' || !name || name.startsWith('$')) {
    throw new Error("variable name must be a non-empty string without a leading '$'")
  }
  if (!Object.hasOwn(operation, 'value')) throw new Error('setvar needs a value')
  let sample = value
  if (Array.isArray(value)) {
    if (!value.length || !value.every(entry => isObject(entry) && Object.hasOwn(entry, 'value'))) {
      throw new Error('themed variables need an array of {value, theme} entries')
    }
    sample = value[0].value
    for (const entry of value) {
      const selector = Object.hasOwn(entry, 'theme') ? entry.theme : {}
      if (!isObject(selector) || Object.entries(selector).some(([axis, choice]) => !axis || typeof choice !== 'string' || !choice)) {
        throw new Error('theme must map each axis to a non-empty string')
      }
    }
  }
  let type = operation.type
  if (!pythonTruthy(type)) {
    type = typeof sample === 'boolean' || typeof sample === 'number'
      ? typeof sample : typeof sample === 'string' && sample.startsWith('#') ? 'color' : 'string'
  }
  if (typeof type !== 'string' || !VARIABLE_TYPES.includes(type)) {
    throw new Error(`unknown variable type: ${pythonRepr(type)}`)
  }
  if (!Object.hasOwn(data, 'variables')) data.variables = {}
  const variables = data.variables
  if (!isObject(variables)) {
    if (Array.isArray(variables)) throw new TypeError('list indices must be integers or slices, not str')
    const types = { string: 'str', number: Number.isInteger(variables) ? 'int' : 'float', boolean: 'bool' }
    const kind = types[typeof variables as keyof typeof types] ?? 'NoneType'
    throw new TypeError(`'${kind}' object does not support item assignment`)
  }
  setOwn(variables, name, { type, value })
  return { op: 'setvar', name }
}

function applyOp(data: JsonObject, operation: JsonObject, aliases: Aliases): JsonObject {
  const kind = operation.op
  switch (kind) {
    case 'add': {
      const input = resolveRefs(data, operation.node, aliases)
      const parent = container(data, resolveId(data, operation.parent, aliases))
      const node = structuredClone(input)
      assignIds(node, collectIds(data))
      ensureChildren(parent).push(node)
      return { op: kind, id: node.id, name: node.name ?? null }
    }
    case 'update': {
      const id = resolveId(data, operation.id, aliases)
      const node = requireNode(data, id)
      const changes = Object.hasOwn(operation, 'set') ? operation.set : {}
      const removals = Object.hasOwn(operation, 'unset') ? operation.unset : []
      if (!isObject(changes)) throw new Error('set must be a JSON object')
      if (!Array.isArray(removals) || !removals.every(key => typeof key === 'string')) {
        throw new Error('unset must be an array of property names')
      }
      const entries = Object.entries(changes)
      const resolved = entries.map(([key, value]) => [key, key === 'ref' ? resolveId(data, value, aliases) : value] as const)
      for (const key of removals) delete node[key]
      for (const [key, value] of resolved) setOwn(node, key, value)
      return { op: kind, id }
    }
    case 'delete':
    case 'move': {
      const id = resolveId(data, operation.id, aliases)
      const parentId = kind === 'move' ? resolveId(data, operation.parent, aliases) : null
      const path = requireNodePath(data, id)
      const node = path.at(-1)!
      const siblings = childNodes(path.at(-2) ?? data)
      if (kind === 'delete') {
        siblings.splice(siblings.indexOf(node), 1)
        return { op: kind, id, name: node.name ?? null }
      }
      const parent = container(data, parentId)
      for (const descendant of walk(node)) {
        if (descendant === parent) throw new Error('cannot move a node into itself or one of its descendants')
      }
      const index = operation.index
      if (index != null && (typeof index !== 'number' || !Number.isInteger(index))) {
        throw new Error('index must be an integer')
      }
      siblings.splice(siblings.indexOf(node), 1)
      const children = ensureChildren(parent)
      children.splice(index == null ? children.length : index, 0, node)
      return { op: kind, id, parent: parentId }
    }
    case 'setvar':
      return setVariable(data, operation)
    default:
      throw new Error(`unknown op: ${pythonRepr(kind)}`)
  }
}

function checkFrameScope(data: JsonObject, frameId: string, operation: JsonObject, aliases: Aliases): void {
  const frame = requireNode(data, frameId)
  const kind = operation.op
  if (kind === 'setvar') throw new Error('setvar affects the entire document; use document scope')
  const scopedIds = collectIds({ children: [frame] })
  if (kind === 'add' || kind === 'move') {
    const parent = resolveId(data, operation.parent, aliases)
    if (typeof parent !== 'string' || !scopedIds.has(parent)) {
      throw new Error(`parent ${pythonRepr(parent)} is outside frame ${frameId}`)
    }
  }
  if (kind === 'update' || kind === 'delete' || kind === 'move') {
    const id = resolveId(data, operation.id, aliases)
    if (typeof id !== 'string' || !scopedIds.has(id)) {
      throw new Error(`node ${pythonRepr(id)} is outside frame ${frameId}`)
    }
    if (id === frameId) {
      const { set, unset } = operation
      const changesIdentity = isObject(set) && (Object.hasOwn(set, 'id') || Object.hasOwn(set, 'type'))
      const removesIdentity = Array.isArray(unset) && (unset.includes('id') || unset.includes('type'))
      if (kind !== 'update' || changesIdentity || removesIdentity) {
        throw new Error('use document scope to remove, move, or change the identity of the frame itself')
      }
    }
  }
}

export function applyOps(data: JsonObject, operations: unknown, frameId?: string | null): JsonObject[] {
  if (!Array.isArray(operations)) throw new Error('ops must be a JSON array of operations')
  if (frameId != null && requireNode(data, frameId).type !== 'frame') {
    throw new Error(`${pythonRepr(frameId)} is not a frame`)
  }
  const results: JsonObject[] = []
  const aliases: Aliases = new Map()
  for (const [index, operation] of operations.entries()) {
    const kind = isObject(operation) ? operation.op : null
    try {
      if (!isObject(operation)) throw new Error('operation must be a JSON object')
      if (frameId != null) checkFrameScope(data, frameId, operation, aliases)
      const alias = operation.as
      if (Object.hasOwn(operation, 'as')) {
        if (kind !== 'add' || typeof alias !== 'string' || !ALIAS_NAME.test(alias)) {
          throw new Error("'as' is for add operations and must be an alias like 'hero' or 'main-title'")
        }
        if (aliases.has(alias)) throw new Error(`alias already defined: ${alias}`)
      }
      const result = applyOp(data, operation, aliases)
      if (typeof alias === 'string') {
        aliases.set(alias, result.id)
        result.as = alias
      }
      results.push(result)
    } catch (error) {
      if (!(error instanceof Error) || error instanceof TypeError) throw error
      throw new BatchError(index + 1, pythonTruthy(kind) ? kind : '?', error.message)
    }
  }
  return results
}
