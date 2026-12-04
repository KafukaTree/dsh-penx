import {
  canHaveChildren, childNodes, CONTAINER_TYPES, isLegacyDocument, isObject, iterNodes, PAGE_VERSION, pythonRepr, pythonTruthy, type JsonObject,
} from './document'

const NODE_TYPES = new Set<string>([
  ...CONTAINER_TYPES, 'rectangle', 'ellipse', 'polygon', 'path', 'text', 'note', 'icon', 'script', 'browser', 'ref',
])
const LEGACY_TYPES = new Set(['line', 'prompt', 'icon_font'])
const LAYOUT_SIZE = /^(?:fit_content|fill_container)(?:\([+-]?(?:\p{Nd}+(?:\.\p{Nd}*)?|\.\p{Nd}+)(?:[eE][+-]?\p{Nd}+)?\))?(?![\s\S])/u
const DIMENSIONS = ['width', 'height'] as const
const LAYOUT_PROPERTIES = [
  ['layout', ['none', 'vertical', 'horizontal']],
  ['alignItems', ['start', 'center', 'end']],
  ['justifyContent', ['start', 'center', 'end', 'space_between', 'space_around']],
] as const

export interface ValidationIssue {
  id: string | null
  path?: string
  name?: string
  issue: string
}

export interface DocumentInspection {
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  count: number
}

function sizeBehavior(value: unknown, behavior: string): boolean {
  return typeof value === 'string' && (value === behavior || value.startsWith(behavior + '('))
}

function hasLayout(node: JsonObject): boolean {
  return (node.type === 'frame' || node.type === 'variants') && node.layout !== 'none'
}

function layoutIssues(node: JsonObject, parent: JsonObject, error: (message: string) => void, warn: (message: string) => void): void {
  if (node.type === 'group') {
    for (const axis of DIMENSIONS) if (Object.hasOwn(node, axis)) error(`group bounds are computed; remove ${axis}`)
  }
  for (const axis of DIMENSIONS) {
    if (!Object.hasOwn(node, axis)) continue
    const value = node[axis]
    const valid = typeof value === 'string'
      ? (value.startsWith('$') && value.length > 1) || LAYOUT_SIZE.test(value)
      : typeof value === 'number' && Number.isFinite(value)
    if (!valid) error(`${axis} ${pythonRepr(value)} is invalid; use a number, $variable, fit_content, or fill_container`)
    if (value === 'fill_container' && (node.layoutPosition === 'absolute' || (!hasLayout(parent) && parent.type !== 'ref'))) {
      warn(`${axis}=fill_container needs a flex parent or a numeric fallback`)
    }
  }
  for (const [property, allowed] of LAYOUT_PROPERTIES) {
    if (Object.hasOwn(node, property) && !allowed.some(value => value === node[property])) {
      error(`${property} ${pythonRepr(node[property])} is invalid; use ${allowed.join(', ')}`)
    }
  }
  if (hasLayout(node)) {
    const flowChildren = childNodes(node).filter(isObject)
      .filter(child => child.layoutPosition !== 'absolute' && child.enabled !== false)
    for (const axis of DIMENSIONS) {
      const value = Object.hasOwn(node, axis) ? node[axis] : 'fit_content'
      if (sizeBehavior(value, 'fit_content') && flowChildren.length && flowChildren.every(child => sizeBehavior(child[axis], 'fill_container'))) {
        warn(`circular ${axis} sizing: fit_content parent and all flow children use fill_container`)
      }
    }
  }
  if (node.type === 'text') {
    const growth = Object.hasOwn(node, 'textGrowth') ? node.textGrowth : 'auto'
    if (growth !== 'auto' && growth !== 'fixed-width' && growth !== 'fixed-width-height') {
      error(`textGrowth ${pythonRepr(growth)} is invalid; use auto, fixed-width, or fixed-width-height`)
    }
    if (node.enabled !== false && pythonTruthy(node.content) && !pythonTruthy(node.fill)) {
      warn('text has content but no fill; add a visible text color')
    }
    if (growth === 'auto' && (Object.hasOwn(node, 'width') || Object.hasOwn(node, 'height'))) {
      warn('textGrowth=auto ignores width and height; use fixed-width to wrap text')
    }
    if ((growth === 'fixed-width' || growth === 'fixed-width-height') && !Object.hasOwn(node, 'width')) {
      warn(`textGrowth=${growth} requires width`)
    }
    if (growth === 'fixed-width-height' && !Object.hasOwn(node, 'height')) {
      warn('textGrowth=fixed-width-height requires height')
    }
  }
}

export function inspectDocument(data: JsonObject): DocumentInspection {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const ids = new Map<string, JsonObject>()
  const refs: { key: Omit<ValidationIssue, 'issue'>; ref: string; ancestors: unknown[] }[] = []
  const legacy = isLegacyDocument(data)
  const paged = data.version === PAGE_VERSION
  const importAliases = new Set(isObject(data.imports) ? Object.keys(data.imports) : [])

  function visit(node: unknown, parent: JsonObject | null, path: string, ancestors: unknown[]): void {
    const id = isObject(node) && typeof node.id === 'string' && node.id ? node.id : null
    const key: Omit<ValidationIssue, 'issue'> = id === null ? { id, path } : { id }
    if (isObject(node) && typeof node.name === 'string') key.name = node.name
    const error = (issue: string) => errors.push({ ...key, issue })
    const warn = (issue: string) => warnings.push({ ...key, issue })
    if (!isObject(node)) {
      error('node must be a JSON object')
      return
    }
    const ancestry = [...ancestors, node.id]
    if (parent !== null) {
      if (id === null) error('id must be a non-empty string')
      else {
        if (id.includes('/')) error("id contains '/'")
        if (ids.has(id)) error('duplicate id')
        ids.set(id, node)
      }
      const { type, ref } = node
      if (paged && parent === data && type !== 'page') error('a 2.26 document can only contain pages at its root')
      if (paged && parent !== data && type === 'page') error('a page must be a direct child of the document')
      if (typeof type !== 'string' || !(NODE_TYPES.has(type) || (paged && type === 'page') || (legacy && LEGACY_TYPES.has(type)))) {
        error(`unknown type ${pythonRepr(type)}`)
      }
      if (Object.hasOwn(node, 'children') && !canHaveChildren(node, legacy, paged)) {
        error(`${pythonRepr(type)} does not support children; use a frame, group, or variants node`)
      }
      if (type === 'ref') {
        if (typeof ref !== 'string' || !ref) error('ref must name a component id')
        else refs.push({ key, ref, ancestors: ancestry })
      }
      layoutIssues(node, parent, error, warn)
    } else if (paged && !childNodes(data).length) {
      error('a 2.26 document must contain at least one page')
    }
    if (Object.hasOwn(node, 'children') && !Array.isArray(node.children)) error('children must be an array')
    for (const [index, child] of childNodes(node).entries()) {
      visit(child, node, `${id ?? path}.children[${index}]`, ancestry)
    }
  }

  visit(data, null, 'document', [])
  for (const { key, ref, ancestors } of refs) {
    const separator = ref.indexOf(':')
    const imported = separator !== -1 && separator < ref.length - 1 && importAliases.has(ref.slice(0, separator))
    if (ancestors.includes(ref)) errors.push({ ...key, issue: `ref points to itself or an ancestor: ${ref}` })
    else if (paged && ids.get(ref)?.type === 'page') errors.push({ ...key, issue: `a page cannot be a ref target: ${ref}` })
    else if (!ids.has(ref) && !imported) errors.push({ ...key, issue: `ref target missing: ${ref}` })
  }
  return { errors, warnings, count: ids.size }
}

export function newIssues(before: readonly ValidationIssue[], after: readonly ValidationIssue[]): ValidationIssue[] {
  const identity = ({ id, path, issue }: ValidationIssue): string => JSON.stringify([id, path, issue])
  const remaining = new Map<string, number>()
  for (const entry of before) {
    const key = identity(entry)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  return after.filter(entry => {
    const key = identity(entry)
    const count = remaining.get(key) ?? 0
    if (!count) return true
    remaining.set(key, count - 1)
    return false
  })
}

function localComponent(instance: JsonObject, nodes: Map<unknown, JsonObject>): JsonObject | undefined {
  const target = nodes.get(instance.ref)
  if (target?.type !== 'variants') return target
  const variants = childNodes(target).filter(isObject)
  const axes = Object.entries(isObject(instance.variant) ? instance.variant : {})
  return variants.find(({ reusable }) => isObject(reusable) && axes.every(([axis, value]) => reusable[axis] === value)) ?? variants[0]
}

// A replacement earlier in the override list can provide children for a later path.
function resolvedOverridePaths(instance: JsonObject, nodes: Map<unknown, JsonObject>): Set<string> {
  const resolved = new Set<string>()
  const component = localComponent(instance, nodes)
  if (!component || !isObject(instance.descendants)) return resolved
  const overrides = new Map<string, JsonObject>()
  for (const [path, override] of Object.entries(instance.descendants)) {
    if (!isObject(override)) continue
    let prefix = ''
    let node: JsonObject | undefined = overrides.get(prefix) ?? component
    for (const id of path.split('/').filter(Boolean)) {
      if (!node) break
      const parent: JsonObject | undefined = node.type === 'ref' && !Array.isArray(node.children) ? localComponent(node, nodes) : node
      const child: JsonObject | undefined = parent && childNodes(parent).filter(isObject)
        .find(child => (overrides.get(`${prefix}/${child.id}`) ?? child).id === id)
      if (!child) { node = undefined; break }
      prefix += `/${child.id}`
      node = overrides.get(prefix) ?? child
    }
    if (!node) continue
    resolved.add(path)
    overrides.set(prefix, Object.hasOwn(override, 'type') ? override : { ...node, ...override })
  }
  return resolved
}

export function lostOverridePaths(before: JsonObject, after: JsonObject): ValidationIssue[] {
  const index = (data: JsonObject) => new Map([...iterNodes(data)].map(node => [node.id, node]))
  const previous = index(before)
  const current = index(after)
  const issues: ValidationIssue[] = []
  for (const instance of current.values()) {
    if (instance.type !== 'ref' || typeof instance.id !== 'string' || !isObject(instance.descendants)) continue
    const original = previous.get(instance.id)
    if (original?.type !== 'ref' || !isObject(original.descendants)) continue
    const working = resolvedOverridePaths(original, previous)
    const remaining = resolvedOverridePaths(instance, current)
    if (![...working].some(path => !remaining.has(path))) continue
    // A path supplied to replace the lost one must resolve too. Existing unrelated errors may remain.
    for (const path of Object.keys(instance.descendants)) {
      if (!remaining.has(path) && (working.has(path) || !Object.hasOwn(original.descendants, path))) {
        issues.push({ id: instance.id, path, issue: `move would break instance override ${path}; update its descendants path in the same batch` })
      }
    }
  }
  return issues
}
