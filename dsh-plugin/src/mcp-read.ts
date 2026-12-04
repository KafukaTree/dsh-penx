import { lstat, readdir, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { RevisionConflict } from './design-storage'
import {
  childNodes, designPath, errorCode, frameMetadata, historyInfo, isObject, loadDocument, nodeIdentity,
  nodePaths, pythonQuote, pythonTruthy, readErrorMessage, requireNodePath, stripChildren,
  type JsonObject, type SavedDocument,
} from './mcp-document'
import { resolveSelectionReference } from './selection/server'
import { matchingNodes, type NodeSearch } from './cli/find'

type CallEngine = (name: string, args: Record<string, unknown>) => Promise<unknown>
type ReadTool = (args: Record<string, unknown>, callEngine: CallEngine) => Promise<JsonObject>

function connectToRelay(endpoint: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(endpoint)
    const finish = (connected: boolean) => {
      socket.destroy()
      resolve(connected)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(100, () => finish(false))
  })
}

async function relayAvailable(): Promise<boolean> {
  // Desktop bridges keep their own Windows registrations in memory.
  if (process.platform === 'win32') return false
  const uid = process.getuid?.()
  if (uid === undefined) return false
  const directory = process.env.PENX_LIVE_RUNTIME_DIR ?? `/tmp/penx-live-${uid}`
  if (!isAbsolute(directory)) return false
  try {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) return false
    const entries = await readdir(directory, { withFileTypes: true })
    const endpoints = entries.filter(entry => entry.name.startsWith('p-') && entry.name.endsWith('.sock'))
    const reachable = await Promise.all(endpoints.map(async entry => {
      const endpoint = join(directory, entry.name)
      const socket = entry.isSocket()
        || (entry.isSymbolicLink() && await stat(endpoint).then(item => item.isSocket(), () => false))
      return socket && await connectToRelay(endpoint)
    }))
    return reachable.some(Boolean)
  } catch {
    return false
  }
}

async function matchingCanvas(file: string, revision: string, callEngine: CallEngine): Promise<string | null> {
  if (!await relayAvailable()) return null
  const routes = await callEngine('canvas_routes', {}).catch(() => null)
  if (!Array.isArray(routes)) return null
  const matches = new Set<string>()
  for (const route of routes) {
    if (!isObject(route) || route.revision !== revision || typeof route.canvasId !== 'string') continue
    const historical = route.mode === 'history'
    if ((historical || route.ready === true) && (historical ? route.snapshotFile : route.file) === file) {
      matches.add(route.canvasId)
    }
  }
  return matches.size === 1 ? matches.values().next().value ?? null : null
}

function variablesLength(value: unknown): number {
  if (isObject(value)) return Object.keys(value).length
  if (Array.isArray(value)) return value.length
  if (typeof value === 'string') return [...value].length
  const type = value === null ? 'NoneType' : typeof value === 'boolean' ? 'bool' : Number.isInteger(value) ? 'int' : 'float'
  throw new Error(`object of type '${type}' has no len()`)
}

export function documentSummary(file: string, doc: SavedDocument, firstParents?: Map<unknown, JsonObject | undefined>) {
  const { data, revision } = doc
  const roots = childNodes(data).filter(isObject).map(root => ({
    ...nodeIdentity(root), w: root.width ?? null, h: root.height ?? null,
  }))
  let nodes = 0
  for (const path of nodePaths(data)) {
    nodes += 1
    const id = path.at(-1)?.id ?? null
    if (firstParents && !firstParents.has(id)) firstParents.set(id, path.at(-2))
  }
  return {
    file, version: data.version ?? null, revision, roots, nodes,
    variables: variablesLength(Object.hasOwn(data, 'variables') ? data.variables : {}),
    themes: pythonTruthy(data.themes) ? data.themes : {},
  }
}

export function inspectDocument(file: string, doc: SavedDocument, frameId?: string | null, nodeId?: string | null): JsonObject {
  const firstParents = nodeId != null ? new Map<unknown, JsonObject | undefined>() : undefined
  const info = { ...documentSummary(file, doc, firstParents) } as ReturnType<typeof documentSummary> & { selection?: JsonObject }
  const { data } = doc
  const requireNode = (id: unknown): JsonObject => {
    try {
      return requireNodePath(data, id).at(-1)!
    } catch (error) {
      throw new Error(`Cannot inspect the saved .pen file: ${readErrorMessage(error)}`)
    }
  }

  let frame = frameId ? requireNode(frameId) : undefined
  if (nodeId !== null && nodeId !== undefined) {
    const node = requireNode(nodeId)
    const lineage = []
    const ancestors = new Set<JsonObject>()
    for (let current: JsonObject | undefined = node; current; current = firstParents?.get(current.id ?? null)) {
      if (!Object.hasOwn(current, 'id')) throw new Error("'id'")
      if (ancestors.has(current)) throw new Error('Ambiguous selection path. Use read_nodes to verify the target.')
      ancestors.add(current)
      lineage.push(current)
    }
    if (frame && !lineage.includes(frame)) {
      throw new Error(`Selected node ${pythonQuote(nodeId)} is outside frame ${pythonQuote(frameId!)}.`)
    }
    frame ??= lineage.find(ancestor => ancestor.type === 'frame')
    info.selection = { node: stripChildren(node), path: lineage.reverse().map(nodeIdentity) }
  } else if (!frame) {
    const frames = childNodes(data).filter(isObject).flatMap(root => root.type === 'page' ? childNodes(root).filter(isObject) : [root])
      .filter(node => node.type === 'frame')
    if (frames.length === 1 && pythonTruthy(frames[0]?.id)) frame = requireNode(frames[0]?.id)
  }
  if (frame && frame.type !== 'frame') {
    throw new Error(`${pythonQuote(frame.id as string)} is not a frame. Use inspect_design to verify the target.`)
  }
  return { ...info, frame: frame ? frameMetadata(frame) : null }
}

function compactHistory(info: JsonObject | null) {
  const versions = Array.isArray(info?.versions) ? info.versions.filter(isObject) : []
  return {
    tracked: info?.tracked === true,
    versions: versions.length,
    recent: versions.slice(0, 3).map(version => ({ revision: version.revision ?? null, savedAt: version.savedAt ?? null, file: version.file ?? null })),
  }
}

async function inspectDesign(
  { file_path, frame_id, node_id }: { file_path: string; frame_id?: string | null; node_id?: string | null },
  callEngine: CallEngine,
): Promise<JsonObject> {
  const { file } = await designPath(file_path)
  let doc: SavedDocument
  try {
    doc = await loadDocument(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' && await relayAvailable()) {
      return await callEngine('inspect_draft', { file_path, frame_id, node_id }) as JsonObject
    }
    throw new Error(`Cannot inspect the saved .pen file: ${readErrorMessage(error)}`)
  }
  const history = await historyInfo(file).catch(() => null)
  return {
    ...inspectDocument(file, doc, frame_id, node_id),
    canvasId: await matchingCanvas(file, doc.revision, callEngine),
    history: compactHistory(history),
  }
}

function pythonNumber(value: number, source?: string): string {
  if (source && !/[.eE]/u.test(source)) return source === '-0' ? '0' : source
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf'
  const magnitude = Math.abs(value)
  if (magnitude && (magnitude < 0.0001 || magnitude >= 1e16)) {
    return value.toExponential().replace(/e([+-])(\d)$/u, 'e$10$2')
  }
  if (source && Number.isInteger(value)) return Object.is(value, -0) ? '-0.0' : `${value}.0`
  return String(value)
}

function pythonText(value: unknown, repr: boolean, sources?: SavedDocument['numberSources'], source?: string): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return pythonNumber(value, source)
  if (typeof value === 'string') return repr ? pythonQuote(value) : value
  if (Array.isArray(value)) {
    const parts = value.map((item, index) => pythonText(item, true, sources, sources?.get(value)?.get(String(index))))
    return `[${parts.join(', ')}]`
  }
  if (isObject(value)) {
    const parts = Object.entries(value).map(([key, item]) => {
      return `${pythonQuote(key)}: ${pythonText(item, true, sources, sources?.get(value)?.get(key))}`
    })
    return `{${parts.join(', ')}}`
  }
  return String(value)
}

export function* treeRows(node: unknown, depth: number, sources?: SavedDocument['numberSources'], level = 0): Generator<string> {
  const indent = '  '.repeat(level)
  if (!isObject(node)) {
    yield `${indent}? invalid node (see penx lint)`
    return
  }
  const property = (key: string, missing: string) => Object.hasOwn(node, key)
    ? pythonText(node[key], false, sources, sources?.get(node)?.get(key)) : missing
  const id = property('id', '?')
  const type = property('type', '?')
  const name = pythonTruthy(node.name) ? property('name', '') : ''
  const size = node.width != null || node.height != null ? ` [${property('width', 'None')}x${property('height', 'None')}]` : ''
  const position = node.x != null || node.y != null ? ` @${property('x', 'None')},${property('y', 'None')}` : ''
  yield `${indent}${id} ${type} ${name}${size}${position}`
  if (level < depth) {
    for (const child of childNodes(node)) yield* treeRows(child, depth, sources, level + 1)
  }
}

async function readNodes(
  { file_path, node_id = null, depth = 2, limit = 80 }: { file_path: string; node_id?: string | null; depth?: number; limit?: number },
  callEngine: CallEngine,
): Promise<JsonObject> {
  const { file } = await designPath(file_path)
  try {
    const { data, revision, numberSources } = await loadDocument(file, true)
    const roots = node_id ? [requireNodePath(data, node_id).at(-1)] : childNodes(data)
    const lines: string[] = []
    outer: for (const node of roots) {
      for (const line of treeRows(node, depth, numberSources)) {
        if (lines.length === limit) {
          lines.push(`… limited to ${limit} rows; narrow with --id or --depth`)
          break outer
        }
        lines.push(line)
      }
    }
    return {
      file, nodeId: node_id, tree: lines.join('\n').replace(/[\p{White_Space}\x1c-\x1f]+$/u, ''), revision,
      canvasId: await matchingCanvas(file, revision, callEngine),
    }
  } catch (error) {
    throw new Error(readErrorMessage(error))
  }
}

export function limitDepth(node: unknown, depth: number): unknown {
  if (!isObject(node)) return node
  if (depth === 0) return stripChildren(node)
  return Array.isArray(node.children) ? { ...node, children: node.children.map(child => limitDepth(child, depth - 1)) } : node
}

function cliError(error: unknown): Error {
  return new Error(`{"ok": false, "error": ${JSON.stringify(readErrorMessage(error))}}`)
}

async function getNode({ file_path, node_id, depth = 0 }: { file_path: string; node_id: string; depth?: number }): Promise<JsonObject> {
  const { file } = await designPath(file_path)
  try {
    const { data } = await loadDocument(file)
    const node = node_id ? requireNodePath(data, node_id).at(-1)! : data
    return limitDepth(node, depth) as JsonObject
  } catch (error) {
    throw cliError(error)
  }
}

// The renderer resolves every own property except children, so any $name string is a reference.
function variableReferences(data: JsonObject, variables: JsonObject) {
  const references = new Map<string, { count: number; nodes: Set<string>; properties: Set<string> }>()
  const visit = (value: unknown, nodeId: string, property: string, depth: number) => {
    if (typeof value === 'string') {
      if (value.length < 2 || !value.startsWith('$')) return
      const name = value.slice(1)
      const item = references.get(name) ?? { count: 0, nodes: new Set<string>(), properties: new Set<string>() }
      item.count += 1
      if (nodeId) item.nodes.add(nodeId)
      item.properties.add(property)
      references.set(name, item)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, nodeId, property, depth)
      return
    }
    if (!isObject(value)) return
    for (const [key, item] of Object.entries(value)) visit(item, nodeId, depth < 2 ? `${property}.${key}` : property, depth + 1)
  }
  for (const path of nodePaths(data)) {
    const node = path.at(-1)!
    const nodeId = typeof node.id === 'string' ? node.id : ''
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'children') visit(value, nodeId, key, 0)
    }
  }
  // A variable may resolve through another variable, which keeps it from being reported as unused.
  for (const [name, entry] of Object.entries(variables)) visit(entry, '', `variables.${name}`, 0)
  return references
}

async function listVariables({ file_path }: { file_path: string }): Promise<JsonObject> {
  const { file } = await designPath(file_path)
  let data: JsonObject
  let revision: string
  try {
    ({ data, revision } = await loadDocument(file))
  } catch (error) {
    throw cliError(error)
  }
  const variables = Object.hasOwn(data, 'variables') ? data.variables : {}
  if (!isObject(variables)) throw new Error('The document variables must be a JSON object.')
  const references = variableReferences(data, variables)
  const names = Object.keys(variables)
  const usage = names.filter(name => references.has(name)).map(name => {
    const item = references.get(name)!
    return { name, references: item.count, nodes: [...item.nodes].slice(0, 8), properties: [...item.properties].slice(0, 8) }
  }).sort((first, second) => second.references - first.references || (first.name < second.name ? -1 : 1))
  return {
    file, revision, variables,
    usage: usage.slice(0, 50), ...(usage.length > 50 && { usageOmitted: usage.length - 50 }),
    unused: names.filter(name => !references.has(name)).sort(),
    // Prices and other prose that starts with $ are not variable references.
    undeclared: [...references.keys()].filter(name => !Object.hasOwn(variables, name) && /^[A-Za-z_][\w.-]*$/u.test(name)).sort(),
  }
}

// DSH clips long tool text. Count the compact JSON's UTF-16 code units,
// including escapes, separators and pagination metadata.
const FIND_SUMMARY_LIMIT = 8191

function summarizeSearchString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length <= 160) return value
  return value.slice(0, 159).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

function summarySearchHit(node: JsonObject, path: JsonObject[], textPreview: string | undefined, budget: number) {
  const identity = nodeIdentity(node)
  const name = summarizeSearchString(identity.name)
  const type = summarizeSearchString(identity.type)
  const id = typeof identity.id === 'string' ? identity.id : null
  const hit = {
    id, name, type,
    ...(typeof identity.name === 'string' && name !== identity.name && { nameTruncated: true }),
    ...(typeof identity.type === 'string' && type !== identity.type && { typeTruncated: true }),
    ...(textPreview !== undefined && { textPreview }),
  }
  const ids = path.map(layer => typeof layer.id === 'string' ? layer.id : null)
  const withPath = (kept: (string | null)[]) => ({
    ...hit, path: kept, ...(ids.length > kept.length && { pathOmitted: ids.length - kept.length }),
  })
  const all = withPath(ids)
  if (JSON.stringify(all).length <= budget) return all
  // Only shorten lineage when the hit cannot fit even on its own page.
  // Keep the exact matched ID and, when possible, the root and nearest parents.
  for (const kept of [[ids[0]!, ...ids.slice(Math.max(1, ids.length - 6))], ids.slice(-1)]) {
    const partial = withPath(kept)
    if (JSON.stringify(partial).length <= budget) return partial
  }
  // A pathological saved ID cannot fit. Its exact position remains available
  // through this result's offset and the index within the page in full mode.
  return { ...withPath([]), id: null, idOmitted: true }
}

async function findNodes({ file_path, expected_revision, limit = 20, offset = 0, detail = 'summary', ...filters }: NodeSearch & {
  file_path: string; expected_revision?: string; limit?: number; offset?: number; detail?: 'summary' | 'full'
}): Promise<JsonObject> {
  if (!filters.name && !filters.text && !filters.type && !filters.within) throw new Error('Pass name, text, type, or within to search.')
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be between 1 and 500 and an integer.')
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative safe integer.')
  if (detail !== 'summary' && detail !== 'full') throw new Error('detail must be summary or full.')
  const { file } = await designPath(file_path)
  const { data, revision } = await loadDocument(file)
  if (expected_revision !== undefined && expected_revision !== revision) throw new RevisionConflict()
  let source: { file: string | null; fileOmitted?: true } = { file }
  const page = (nodes: JsonObject[], hasMore: boolean, count = nodes.length, nextOffset = hasMore ? offset + count : null) =>
    ({ ...source, revision, offset, count, truncated: hasMore, hasMore, nextOffset, nodes })
  const rowBudget = () => FIND_SUMMARY_LIMIT - JSON.stringify(page([], false, limit, Number.MAX_SAFE_INTEGER)).length
  // Unusually long file paths may expand after JSON escaping. The caller
  // already has the path needed to continue the search.
  if (detail === 'summary' && rowBudget() < 4096) source = { file: null, fileOmitted: true }
  const budget = detail === 'summary' ? rowBudget() : Infinity
  const hits: JsonObject[] = []
  let totalLength = 0
  let skipped = 0
  for (const { node, path, textPreview } of matchingNodes(data, filters)) {
    if (skipped < offset) { skipped += 1; continue }
    if (hits.length === limit) return page(hits, true)
    if (detail === 'full') {
      hits.push({ ...nodeIdentity(node), path: path.map(nodeIdentity), ...(textPreview !== undefined && { textPreview }) })
      continue
    }
    const hit = summarySearchHit(node, path, textPreview, budget)
    const length = JSON.stringify(hit).length + Number(hits.length > 0)
    if (totalLength + length > budget) return page(hits, true)
    hits.push(hit)
    totalLength += length
  }
  return page(hits, false)
}

export const readTools: Record<string, ReadTool> = {
  inspect_design: (args, callEngine) => inspectDesign(args as Parameters<typeof inspectDesign>[0], callEngine),
  resolve_selection_reference: args => resolveSelectionReference(args as unknown as Parameters<typeof resolveSelectionReference>[0]),
  read_nodes: (args, callEngine) => readNodes(args as Parameters<typeof readNodes>[0], callEngine),
  find_nodes: args => findNodes(args as Parameters<typeof findNodes>[0]),
  get_node: args => getNode(args as Parameters<typeof getNode>[0]),
  list_variables: args => listVariables(args as Parameters<typeof listVariables>[0]),
}
