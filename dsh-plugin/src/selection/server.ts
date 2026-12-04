import {
  designPath, frameMetadata, isSnapshot, loadReferenceDocument, loadSnapshot, nodePaths,
  pythonTruthy, revisionPattern,
  type JsonObject, type SavedDocument,
} from '../mcp-document'
import { FILE_TOKEN } from '../design/document'
import type { PenxNode } from './protocol'

interface SelectionReference {
  file_path: string
  revision: string
  mode: 'saved' | 'history' | 'draft'
  nodes: PenxNode[]
}

type ScopeIssue = { nodeId: string; reason: 'node_missing' | 'type_changed' | 'ambiguous_id' }

function referenceScopes(doc: SavedDocument, requested: PenxNode[]): { nodes: JsonObject[] } | { issue: ScopeIssue } {
  const ids = new Set(requested.map(node => node.id))
  const paths = new Map<string, JsonObject[]>()
  const counts = new Map<string, number>()
  for (const path of nodePaths(doc.data)) {
    const id = path.at(-1)?.id
    if (typeof id !== 'string') continue
    counts.set(id, (counts.get(id) ?? 0) + 1)
    if (ids.has(id)) paths.set(id, path)
  }

  const nodes: JsonObject[] = []
  for (const reference of requested) {
    const nodeId = reference.id
    const path = paths.get(nodeId)
    if (!path) return { issue: { nodeId, reason: 'node_missing' } }
    if (path.at(-1)?.type !== reference.type) return { issue: { nodeId, reason: 'type_changed' } }
    if (path.some(node => typeof node.id !== 'string' || !node.id || counts.get(node.id) !== 1)) {
      return { issue: { nodeId, reason: 'ambiguous_id' } }
    }
    const frame = path.slice().reverse().find(node => node.type === 'frame')
    const identity = path.map(node => ({
      id: node.id, name: pythonTruthy(node.name) ? node.name : node.id, type: node.type ?? null,
    }))
    nodes.push({ ...identity.at(-1), frame: frame ? frameMetadata(frame) : null, path: identity })
  }
  return { nodes }
}

export async function resolveSelectionReference({
  file_path, revision, mode, nodes,
}: SelectionReference): Promise<JsonObject> {
  const reference = { mode, referenceRevision: revision }
  function unavailable(reason: string, hint: string, details: JsonObject = {}): JsonObject {
    return { ...reference, status: 'unavailable', readOnly: true, reason, hint, ...details }
  }

  const reselect = 'Check the original selection and attach it again. Do not use the current live selection as a substitute.'
  if (mode === 'draft') {
    return unavailable('draft', 'Save the draft, then select the layers and attach a new reference.')
  }
  if (!revisionPattern.test(revision) || !nodes.length || nodes.some(node => !node.id || !node.type)) {
    return unavailable('invalid_reference', reselect)
  }
  const path = await designPath(file_path).catch(() => null)
  if (!path) return unavailable('invalid_reference', reselect)
  const { file, requested } = path
  if (requested !== file) {
    return unavailable('file_unavailable', 'The original .pen path now resolves to a different location. ' + reselect)
  }
  if (mode === 'saved' && isSnapshot(file)) {
    return unavailable('invalid_reference', 'Resolve history snapshots using the original board path and history mode.')
  }

  let doc = await loadReferenceDocument(file).catch(() => null)
  let snapshotFile: string | undefined
  if (mode === 'history' && doc?.revision !== revision) {
    const snapshot = await loadSnapshot(file, revision).catch(() => null)
    if (!snapshot) return unavailable('snapshot_unavailable', 'The exact historical revision is unavailable. ' + reselect)
    doc = snapshot
    snapshotFile = snapshot.file
  }
  if (!doc) return unavailable('file_unavailable', 'The original .pen file cannot be read. ' + reselect)
  const scoped = referenceScopes(doc, nodes)
  if ('issue' in scoped) {
    return unavailable(scoped.issue.reason, reselect, { nodeId: scoped.issue.nodeId })
  }
  const same = doc.revision === revision
  if (!same) {
    const original = await loadSnapshot(file, revision).catch(() => null)
    const token = doc.data.fileToken
    if (!original || typeof token !== 'string' || !FILE_TOKEN.test(token) || original.data.fileToken !== token) {
      return unavailable('unconfirmed', 'The original revision and current file could not be verified as the same board. ' + reselect)
    }
    const originalScopes = referenceScopes(original, nodes)
    if ('issue' in originalScopes || !originalScopes.nodes.every((node, index) => node.name === nodes[index]?.name)) {
      return unavailable('unconfirmed', 'The original selection could not be verified in its saved revision. ' + reselect)
    }
  }

  return {
    ...reference, status: same ? 'same' : 'revalidated', revision: doc.revision,
    readOnly: mode === 'history', nodes: scoped.nodes,
    ...(mode === 'saved' ? { file } : snapshotFile ? { snapshotFile } : {}),
  }
}
