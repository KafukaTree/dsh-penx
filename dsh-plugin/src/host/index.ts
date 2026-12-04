import { readDesign } from '../design-storage'
import { isObject, pythonQuote, type JsonObject } from '../mcp-document'
import { inspectDocument } from '../mcp-read'
import { startBridge, type RunningBridge } from './server'
import { registry } from './registry'
import { blankDraft, errorCode, liveActor, penPath, stringArgument } from './shared'
import type { RefreshMetadata } from './canvas'

let standalone: Promise<RunningBridge> | undefined

export async function openBoard(_root: string, args: JsonObject) {
  const file = penPath(args.file_path)
  await readDesign(file)
  let viewId = typeof args.view_id === 'string' ? args.view_id : undefined
  if (viewId === undefined) {
    const workspaces = await registry.workspaces()
    const matching = workspaces.filter(workspace => workspace.files.includes(file))
    const candidates = matching.length ? matching : workspaces
    if (candidates.length === 1) viewId = candidates[0]!.viewId
    else if (candidates.length) {
      return { file, state: 'manual', viewIds: candidates.map(item => item.viewId),
        hint: 'Choose the intended PenX panel and call open_board again with its viewId as view_id.' }
    }
  }
  if (viewId === undefined) {
    return { file, state: 'manual', hint: 'Open the PenX panel, choose Open Local Files (打开本机文件), and select the returned file.' }
  }
  if (!await registry.openFiles(viewId, [file])) throw new Error(`No connected PenX workspace accepts view_id ${pythonQuote(viewId)}.`)
  return { file, state: 'queued', viewId }
}

export async function openLiveCanvas(root: string, args: JsonObject) {
  const file = penPath(args.file_path)
  const draft = await readDesign(file).then(() => false, async error => {
    if (errorCode(error) === 'ENOENT' && await readDraft(root, file)) return true
    throw error
  })
  standalone ??= startBridge(root, { registry, standalone: true }).catch(error => { standalone = undefined; throw error })
  const { state } = await standalone
  const session = await state.serial(() => state.open(file, undefined, draft))
  return session.canvas.status()
}

export async function closeStandaloneCanvases() {
  const bridge = await standalone?.catch(() => undefined)
  if (bridge) await bridge.close()
  standalone = undefined
}

export async function canvasRoutes(_root: string) {
  return (await registry.routes()).map(route => route.state)
}

export async function liveCanvasStatus(root: string, args: JsonObject) {
  const file = args.file_path == null ? undefined : penPath(args.file_path)
  const canvasId = typeof args.canvas_id === 'string' ? args.canvas_id : undefined
  if (file === undefined && canvasId === undefined) {
    return { canvases: (await canvasRoutes(root)).filter(state => state.ready || state.mode === 'history') }
  }
  return (await registry.select(file, canvasId, true)).state
}

export async function callLiveCanvas(_root: string, args: JsonObject, meta?: JsonObject) {
  const file = penPath(args.file_path)
  const name = stringArgument(args, 'name')
  const canvasId = typeof args.canvas_id === 'string' ? args.canvas_id : undefined
  const route = await registry.select(file, canvasId)
  const { value, revision } = await registry.call(route, name, isObject(args.arguments) ? args.arguments : {}, liveActor(args.actor ?? meta?.['penx/actor']))
  if (name === 'save') {
    if (value !== 0 && value !== 1) throw new Error(`The editor did not save the file (status ${String(value)}).`)
    return [{ type: 'text', text: JSON.stringify({ saved: true, result: value, revision }) }]
  }
  if (!isObject(value)) throw new Error('Invalid native tool reply from the PenX editor.')
  const content = Array.isArray(value.content) ? value.content.filter(isObject) : []
  if (value.isError) throw new Error(content.filter(item => item.type === 'text').map(item => item.text).join('\n') || 'The editor returned an error.')
  return content.filter(item => item.type === 'text' || item.type === 'image')
}

export async function notifySavedPanels(file: string, metadata: RefreshMetadata) {
  return registry.notifySavedPanels(penPath(file), metadata)
}

export async function readDraft(_root: string, filePath: string): Promise<{ data: JsonObject; revision: string } | null> {
  const file = penPath(filePath)
  const route = await registry.select(file).catch(() => null)
  if (!route?.state.unsavedDraft) return null
  const saved = await readDesign(file).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error
    return null
  })
  return saved ? null : blankDraft()
}

export async function inspectDraft(root: string, args: JsonObject) {
  const file = penPath(args.file_path)
  const draft = await readDraft(root, file)
  if (!draft) throw new Error(`Cannot inspect the saved .pen file: No such file: ${file}`)
  const frameId = typeof args.frame_id === 'string' ? args.frame_id : null
  const nodeId = typeof args.node_id === 'string' ? args.node_id : null
  return { ...inspectDocument(file, draft, frameId, nodeId), unsavedDraft: true }
}
