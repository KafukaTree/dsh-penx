import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { isObject, nodePaths, parseDocument, type JsonObject } from '../../mcp-document'
import { assetDirectory, decodePath } from '../assets'
import { findNode, nodeChildren, object } from './geometry'

interface RenderSource { data: JsonObject; directory?: string }
type RefIssue = 'missing' | 'cycle'

// A path may cross another instance. Keep the unconsumed override on that
// instance, where its own component (and possibly its own library) is known.
function overrideDescendant(instance: JsonObject, path: string, override: JsonObject): JsonObject | undefined {
  const ids = path.split('/').filter(Boolean)
  if (!ids.length) return undefined
  let descendant: JsonObject = instance
  for (let i = 0; i < ids.length; i++) {
    if (descendant.type === 'ref') {
      descendant.descendants = { ...object(descendant.descendants), [ids.slice(i).join('/')]: override }
      return descendant
    }
    let next = nodeChildren(descendant).find(child => child.id === ids[i]) ?? findNode(descendant, ids[i])
    if (!next) {
      const named = [...nodePaths(descendant)].map(lineage => lineage.at(-1)!).filter(child => child.name === ids[i])
      if (named.length === 1) next = named[0]
    }
    if (!next) return undefined
    descendant = next
  }
  if (Object.hasOwn(override, 'type')) {
    const id = descendant.id
    for (const key of Object.keys(descendant)) delete descendant[key]
    descendant.id = id
  }
  for (const [key, value] of Object.entries(override)) {
    Object.defineProperty(descendant, key, { value, writable: true, enumerable: true, configurable: true })
  }
  return descendant
}

/** Resolves saved components, theme variables and the document that owns each image. */
export class RenderDocument {
  private source: RenderSource
  private readonly libraries = new Map<string, RenderSource | undefined>()
  private readonly activeRefs = new Set<JsonObject>()
  private readonly imageSources = new WeakMap<JsonObject, RenderSource>()
  private readonly refSources = new WeakMap<JsonObject, RenderSource>()
  private theme: JsonObject = {}

  constructor(data: JsonObject, file?: string, theme?: JsonObject, private readonly onResource?: (file: string) => void) {
    this.source = { data, directory: file ? assetDirectory(file) : undefined }
    if (file) this.libraries.set(resolve(file), this.source)
    for (const [axis, choices] of Object.entries(object(data.themes))) {
      this.theme[axis] = Array.isArray(choices) ? choices[0] : undefined
    }
    Object.assign(this.theme, theme)
  }

  get inInstance() { return this.activeRefs.size > 0 }

  imageDirectory(fill: JsonObject) { return (this.imageSources.get(fill) ?? this.source).directory }

  withTheme<T>(theme: unknown, visit: () => T): T {
    if (!isObject(theme)) return visit()
    const previous = this.theme
    this.theme = { ...previous, ...theme }
    try { return visit() } finally { this.theme = previous }
  }

  private loadLibrary(file: string): RenderSource | undefined {
    if (!this.libraries.has(file)) {
      this.onResource?.(file)
      let source: RenderSource | undefined
      try {
        if (statSync(file).isFile()) source = { data: parseDocument(readFileSync(file)).data, directory: assetDirectory(file) }
      } catch { /* A missing library is reported at the reference that needs it. */ }
      this.libraries.set(file, source)
    }
    return this.libraries.get(file)
  }

  private library(source: RenderSource, alias: string): RenderSource | undefined {
    const path = object(source.data.imports)[alias]
    if (typeof path !== 'string' || !source.directory || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path)) return undefined
    const decoded = decodePath(path)
    return this.loadLibrary(resolve(source.directory, decoded))
      ?? (decoded !== path ? this.loadLibrary(resolve(source.directory, path)) : undefined)
  }

  resolve(value: unknown, variables = new Set<string>()): unknown {
    if (typeof value === 'string' && value.startsWith('$')) {
      if (variables.has(value)) return value
      const variable = object(object(this.source.data.variables)[value.slice(1)]).value
      let chosen = variable
      if (Array.isArray(variable)) {
        chosen = undefined
        for (const item of variable) {
          const entry = object(item)
          if (Object.entries(object(entry.theme)).every(([key, axis]) => (this.theme[key] ?? null) === axis)) chosen = entry.value
        }
        chosen ??= object(variable[0]).value
      }
      if (chosen == null) return value
      variables.add(value)
      try { return this.resolve(chosen, variables) } finally { variables.delete(value) }
    }
    if (Array.isArray(value)) return value.map(item => this.resolve(item, variables))
    if (!isObject(value)) return value
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.resolve(item, variables)]))
    if (result.type === 'image') this.imageSources.set(result, this.imageSources.get(value) ?? this.source)
    if (result.type === 'ref') this.refSources.set(result, this.refSources.get(value) ?? this.source)
    return result
  }

  resolveNode(input: JsonObject): JsonObject {
    // Visit children only when drawn, in their own theme and component scope.
    const { children, ...properties } = input
    const node = object(this.resolve(properties))
    if (node.type === 'ref') this.refSources.set(node, this.refSources.get(input) ?? this.source)
    if (children !== undefined) node.children = children
    return node
  }

  withInstance<T>(node: JsonObject, draw: (instance: JsonObject) => T, issue: (reason: RefIssue) => T,
    missingOverride?: (path: string) => void): T {
    const ref = String(node.ref ?? '')
    let source = this.refSources.get(node) ?? this.source
    let target = ref ? findNode(source.data, ref) : undefined
    if (!target && ref.includes(':')) {
      const colon = ref.indexOf(':')
      const library = this.library(source, ref.slice(0, colon))
      if (library) {
        source = library
        target = findNode(source.data, ref.slice(colon + 1))
      }
    }
    if (target?.type === 'variants') {
      const variants = nodeChildren(target)
      const axes = Object.fromEntries(Object.entries(object(target.reusable)).filter(([, values]) => Array.isArray(values) && values.length)
        .map(([axis, values]) => [axis, (values as unknown[])[0]]))
      Object.assign(axes, object(node.variant))
      target = variants.find(child => isObject(child.reusable) && Object.entries(child.reusable)
        .every(([axis, value]) => axes[axis] === value)) ?? variants[0]
    }
    if (!target) return issue('missing')
    if (this.activeRefs.has(target)) return issue('cycle')
    const instance = structuredClone(target)
    for (const [path, override] of Object.entries(object(node.descendants))) {
      const replaced = isObject(override) ? overrideDescendant(instance, path, override) : undefined
      if (!replaced) missingOverride?.(path)
      else if (isObject(override) && override.type === 'ref' && replaced.type === 'ref' && override.ref === replaced.ref) {
        // A replacement instance resolves its component beside the document
        // supplying that override, even when embedded in an imported master.
        this.refSources.set(replaced, this.refSources.get(override) ?? this.source)
      }
    }
    const { type: _type, ref: _ref, id: _id, children, descendants: _descendants, variant: _variant, reusable: _reusable, ...own } = node
    const result = { ...instance, ...own }
    // Placements of component definitions belong to their canvas, never to an instance.
    for (const key of ['x', 'y', 'layoutPosition']) if (!Object.hasOwn(node, key)) delete result[key]
    if (children !== undefined) result.children = children
    this.activeRefs.add(target)
    const previous = this.source
    this.source = source
    try { return draw(result) } finally {
      this.source = previous
      this.activeRefs.delete(target)
    }
  }
}
