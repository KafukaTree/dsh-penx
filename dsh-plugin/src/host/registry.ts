import { chmod, lstat, mkdir, readdir, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { basename, isAbsolute, join } from 'node:path'
import { isObject, type JsonObject } from '../mcp-document'
import { type CanvasStatus, LiveCanvas, type RefreshMetadata } from './canvas'
import { equalToken, errorCode, errorMessage, identifier, MAX_OPEN_FILES, PANEL_LEASE_MS } from './shared'

const liveTools = new Set(['get_app_state', 'execute', 'read_skill', 'get_style', 'save'])
const maxMessage = 64 * 1024 * 1024
// Windows keeps sidebar registrations in this bridge. Unix socket permissions
// do not carry over to a Windows named pipe.
const processLocal = () => process.platform === 'win32'

async function runtimeDir(): Promise<string> {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('The PenX relay requires a POSIX user ID.')
  const directory = process.env.PENX_LIVE_RUNTIME_DIR ?? `/tmp/penx-live-${uid}`
  if (!isAbsolute(directory)) throw new Error('PENX_LIVE_RUNTIME_DIR must be an absolute path.')
  await mkdir(directory, { mode: 0o700, recursive: true })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error(`PenX needs a private runtime directory owned by this user: ${directory}`)
  }
  return directory
}

function message(value: JsonObject) {
  const encoded = Buffer.from(JSON.stringify(value) + '\n')
  if (encoded.length > maxMessage) throw new Error('PenX relay message is too large.')
  return encoded
}

function readMessage(socket: Socket, timeout: number): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let length = 0
    const timer = setTimeout(() => finish(new Error('The PenX relay did not answer.')), timeout)
    const ended = () => finish(new Error('Invalid or oversized PenX relay message.'))
    function finish(error: Error | null, value?: JsonObject) {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('end', ended)
      socket.off('close', ended)
      socket.off('error', finish)
      if (error) reject(error)
      else resolve(value!)
    }
    function onData(chunk: Buffer) {
      const end = chunk.indexOf(10)
      const bytes = end < 0 ? chunk : chunk.subarray(0, end)
      length += bytes.length
      if (length >= maxMessage) return ended()
      chunks.push(bytes)
      if (end < 0) return
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
        if (!isObject(parsed)) return ended()
        finish(null, parsed)
      } catch (error) { finish(error as Error) }
    }
    socket.on('data', onData)
    socket.once('end', ended)
    socket.once('close', ended)
    socket.once('error', finish)
  })
}

async function request(endpoint: string, payload: JsonObject, timeout = 500): Promise<JsonObject> {
  const encoded = message(payload)
  const socket = createConnection(endpoint)
  socket.on('error', () => {})
  try {
    const response = readMessage(socket, timeout)
    socket.write(encoded)
    return await response
  } finally { socket.destroy() }
}

interface CanvasRoute {
  state: CanvasStatus
  canvas?: LiveCanvas
  endpoint?: string
}
interface WorkspaceStatus extends JsonObject {
  viewId: string
  files: string[]
  activeFile: string | null
  uiBuild: string | null
}
interface Workspace { state: WorkspaceStatus; token: string; lastPoll: number; pending: string[] }

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function canvasStatus(value: unknown): value is CanvasStatus {
  return isObject(value) && typeof value.file === 'string' && typeof value.canvasId === 'string'
    && (value.view === 'browser' || value.view === 'panel') && typeof value.ready === 'boolean'
}

function workspaceStatus(value: unknown): value is WorkspaceStatus {
  return isObject(value) && typeof value.viewId === 'string' && strings(value.files)
}

export class Registry {
  private canvases = new Set<LiveCanvas>()
  private panels = new Map<string, Workspace>()
  private relay: Promise<{ server: Server; endpoint: string }> | null = null
  private sockets = new Set<Socket>()

  private async ensureRelay() {
    this.relay ??= this.startRelay().catch(error => { this.relay = null; throw error })
    return this.relay
  }

  private async startRelay() {
    const endpoint = join(await runtimeDir(), `p-${process.pid}-${identifier(4)}.sock`)
    if (Buffer.byteLength(endpoint) > (process.platform === 'darwin' ? 103 : 107)) {
      throw new Error('The PenX relay path is too long. Set PENX_LIVE_RUNTIME_DIR to a shorter private path.')
    }
    const server = createServer(socket => {
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
      socket.on('error', () => {})
      void this.serve(socket)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint, () => { server.off('error', reject); resolve() })
    })
    try { await chmod(endpoint, 0o600) }
    catch (error) { server.close(); throw error }
    server.unref()
    return { server, endpoint }
  }

  private async serve(socket: Socket) {
    try {
      const payload = await readMessage(socket, 2_000)
      const result = await this.dispatch(payload)
      if (!socket.destroyed) socket.end(message({ result }))
    } catch (error) {
      if (!socket.destroyed) socket.end(message({ error: errorMessage(error) }))
    }
  }

  async close() {
    if (processLocal()) {
      this.canvases.clear()
      this.panels.clear()
    }
    const relay = await this.relay?.catch(() => null)
    if (!relay) return
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>(resolve => relay.server.close(() => resolve()))
    this.relay = null
  }

  async register(canvas: LiveCanvas) {
    if (!processLocal()) await this.ensureRelay()
    this.canvases.add(canvas)
  }

  unregister(canvas: LiveCanvas) { this.canvases.delete(canvas) }

  private workspace(viewId: string) {
    const workspace = this.panels.get(viewId)
    if (workspace && performance.now() - workspace.lastPoll >= PANEL_LEASE_MS) {
      this.panels.delete(viewId)
      return undefined
    }
    return workspace
  }

  workspaceHasFile(viewId: string, file: string) {
    return this.workspace(viewId)?.state.files.includes(file) ?? false
  }

  async pollWorkspace(viewId: string, token: string, files: string[], activeFile: string | null, uiBuild: string | null, close: boolean) {
    if (!close && !processLocal()) await this.ensureRelay()
    const workspace = this.workspace(viewId)
    if (workspace && !equalToken(workspace.token, token)) throw new Error('This PenX panel is bound to another session.')
    if (close) {
      this.panels.delete(viewId)
      return []
    }
    this.panels.set(viewId, { token, lastPoll: performance.now(), state: { viewId, files, activeFile, uiBuild }, pending: [] })
    return workspace?.pending ?? []
  }

  private localWorkspaces(): WorkspaceStatus[] {
    const workspaces: WorkspaceStatus[] = []
    for (const viewId of this.panels.keys()) {
      const workspace = this.workspace(viewId)
      if (workspace) workspaces.push(workspace.state)
    }
    return workspaces
  }

  localOpenFiles(viewId: string, files: string[]): boolean {
    const workspace = this.workspace(viewId)
    if (!workspace) return false
    const pending = [...new Set([...workspace.pending, ...files])]
    if (new Set([...workspace.state.files, ...pending]).size > MAX_OPEN_FILES) {
      throw new Error(`最多可打开 ${MAX_OPEN_FILES} 个画板。请先关闭一个文件标签。`)
    }
    workspace.pending = pending
    return true
  }

  private dispatch(payload: JsonObject): unknown {
    const { op, file, canvasId, name, arguments: args, actor } = payload
    if (op === 'workspaces') return this.localWorkspaces()
    if (op === 'open-files' && typeof payload.viewId === 'string' && strings(payload.files)) {
      return this.localOpenFiles(payload.viewId, payload.files)
    }
    if (op === 'list') {
      return [...this.canvases.values()].map(canvas => canvas.status())
        .filter(state => state.ready || state.panelReserved || state.mode === 'history')
        .map(state => ({ ...state, url: null }))
    }
    if (typeof file === 'string' && typeof canvasId === 'string') {
      const canvas = [...this.canvases].find(view => view.file === file && view.matchesId(canvasId))
      if (op === 'refresh') return canvas?.queueRefresh(canvasId, payload) ?? false
      if (op === 'call' && typeof name === 'string' && liveTools.has(name) && isObject(args)) {
        if (!canvas) throw new Error('This PenX view is no longer open.')
        return canvas.call(name, args, canvasId, actor)
      }
    }
    throw new Error('Unknown PenX relay operation.')
  }

  private async endpoints(): Promise<string[]> {
    if (processLocal()) return []
    const directory = await runtimeDir()
    const own = (await this.relay)?.endpoint
    const entries = await readdir(directory, { withFileTypes: true })
    return entries.filter(entry => /^p-\d+-[a-f0-9]+\.sock$/.test(entry.name) && entry.isSocket())
      .map(entry => join(directory, entry.name)).filter(endpoint => endpoint !== own).sort()
  }

  private async discover(op: string) {
    return Promise.all((await this.endpoints()).map(async endpoint => {
      try { return { endpoint, result: (await request(endpoint, { op })).result } }
      catch (error) {
        if (errorCode(error) === 'ECONNREFUSED') {
          const pid = Number(basename(endpoint).split('-')[1])
          try { process.kill(pid, 0) }
          catch (check) { if (errorCode(check) === 'ESRCH') await unlink(endpoint).catch(() => {}) }
        }
        return { endpoint, result: null }
      }
    }))
  }

  async routes(): Promise<CanvasRoute[]> {
    const local = [...this.canvases.values()].map(canvas => ({ canvas, state: canvas.status() }))
    const remote = (await this.discover('list')).flatMap(({ endpoint, result }) =>
      Array.isArray(result) ? result.filter(canvasStatus).map(state => ({ state, endpoint })) : [])
    return [...local, ...remote]
  }

  async workspaces(): Promise<WorkspaceStatus[]> {
    const remote = (await this.discover('workspaces')).flatMap(({ result }) => Array.isArray(result) ? result.filter(workspaceStatus) : [])
    return [...this.localWorkspaces(), ...remote]
  }

  async openFiles(viewId: string, files: string[]): Promise<boolean> {
    if (this.localOpenFiles(viewId, files)) return true
    for (const endpoint of await this.endpoints()) {
      const reply = await request(endpoint, { op: 'open-files', viewId, files }).catch(() => null)
      if (reply?.result === true) return true
      if (typeof reply?.error === 'string' && !reply.error.includes('Unknown PenX relay operation')) throw new Error(reply.error)
    }
    return false
  }

  async notifySavedPanels(file: string, metadata: RefreshMetadata): Promise<number> {
    const routes = (await this.routes()).filter(route => route.state.file === file && route.state.ready && route.state.view === 'panel')
    const queued = await Promise.all(routes.map(async ({ state, canvas, endpoint }) => {
      try {
        if (canvas) return await canvas.queueRefresh(state.canvasId, metadata)
        return (await request(endpoint!, { ...metadata, op: 'refresh', file, canvasId: state.canvasId })).result === true
      } catch { return false }
    }))
    return queued.filter(Boolean).length
  }

  async select(file?: string, canvasId?: string, allowPending = false): Promise<CanvasRoute> {
    const candidates = (await this.routes()).filter(({ state }) => (!file || state.file === file) && (!canvasId || state.canvasId === canvasId))
    const ready = candidates.filter(route => route.state.ready)
    if (ready.length > 1) throw new Error('More than one live PenX view matches. Use the canvasId from live_canvas_status.')
    if (ready.length === 1) return ready[0]!
    if (allowPending && candidates.length === 1) return candidates[0]!
    throw new Error(processLocal()
      ? 'No matching PenX canvas in this bridge. Windows live discovery is available within the current bridge process.'
      : 'No matching connected PenX canvas. Check live_canvas_status before trying to edit.')
  }

  async call(route: CanvasRoute, name: string, args: JsonObject, actor: unknown) {
    if (!liveTools.has(name)) throw new Error(`Unknown native PenX tool: '${name}'.`)
    const { state: { file, canvasId }, canvas, endpoint } = route
    if (canvas) return canvas.call(name, args, canvasId, actor)
    const response = await request(endpoint!, { op: 'call', file, canvasId, name, arguments: args, actor }, 40_000).catch(() => {
      throw new Error('The PenX relay lost this canvas. Check its live state before retrying.')
    })
    if (typeof response.error === 'string') throw new Error(response.error)
    if (!isObject(response.result)) throw new Error('Invalid reply from the PenX editor.')
    return { value: response.result.value, revision: response.result.revision }
  }
}

export const registry = new Registry()
