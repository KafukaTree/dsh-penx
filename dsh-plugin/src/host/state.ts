import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { readDesign } from '../design-storage'
import type { JsonObject } from '../mcp-document'
import { LiveCanvas } from './canvas'
import { Registry } from './registry'
import { BridgeError, canonicalPath, capability, equalToken, errorMessage, identifier, PANEL_LEASE_MS, serialQueue } from './shared'

export class CanvasSession {
  readonly id = identifier()
  readonly sidebars = new Set<string>()
  unscoped = false
  clientSidebar: string | undefined

  constructor(readonly canvas: LiveCanvas) {}

  claim(sidebar?: string) {
    if (sidebar === undefined) this.unscoped = true
    else this.sidebars.add(sidebar)
    return this
  }

  status() { return { ...this.canvas.status(), canvasId: this.id, bridgeCanvasId: this.id } }
}

export class BridgeState {
  readonly homeToken = capability()
  readonly sessions = new Map<string, CanvasSession>()
  private readonly sidebars = new Map<string, string>()
  readonly serial = serialQueue()
  baseUrl = ''
  private stopping = false
  private readonly expiryTimer: NodeJS.Timeout

  constructor(readonly root: string, readonly registry = new Registry()) {
    this.expiryTimer = setInterval(() => {
      void this.serial(() => this.releaseExpiredPanels()).catch(error => console.error('[PenX]', errorMessage(error)))
    }, PANEL_LEASE_MS).unref()
  }

  openSidebar(previous: string) {
    const existing = this.sidebars.get(previous)
    if (existing) return { token: previous, viewId: existing }
    const token = capability()
    const viewId = identifier(16)
    this.sidebars.set(token, viewId)
    return { token, viewId }
  }

  requireSidebar(sidebar: string) {
    const viewId = this.sidebars.get(sidebar)
    if (!viewId) throw new BridgeError(404, 'PenX sidebar has closed')
    return viewId
  }

  closeSidebar(sidebar: string) {
    return this.serial(async () => {
      const viewId = this.sidebars.get(sidebar)
      if (!viewId) return
      this.sidebars.delete(sidebar)
      for (const session of this.sessions.values()) await this.releaseSidebarCanvas(session, sidebar)
      await this.registry.pollWorkspace(viewId, sidebar, [], null, null, true)
    })
  }

  async releaseSidebarCanvas(session: CanvasSession, sidebar: string, client?: unknown) {
    if (!session.sidebars.has(sidebar)) return
    if (session.clientSidebar === sidebar) {
      if (!await session.canvas.detachClient('The PenX sidebar closed. Check its live state before retrying.', client)) return
      session.clientSidebar = undefined
    }
    session.sidebars.delete(sidebar)
    if (!session.sidebars.size && !session.unscoped) await this.close(session.id)
    else session.canvas.setPanel(session.clientSidebar !== undefined || (!session.unscoped && session.sidebars.size > 0))
  }

  private async releaseExpiredPanels() {
    for (const session of this.sessions.values()) {
      if (session.canvas.holdsPanel()) continue
      for (const sidebar of session.sidebars) {
        const viewId = this.sidebars.get(sidebar)
        if (!viewId || !this.registry.workspaceHasFile(viewId, session.canvas.file)) {
          await this.releaseSidebarCanvas(session, sidebar)
        }
      }
    }
  }

  async open(file: string, sidebar?: string, draft = false) {
    if (this.stopping) throw new BridgeError(503, 'The PenX bridge is shutting down.')
    const expanded = file.startsWith('~/') ? join(homedir(), file.slice(2)) : file
    if (!isAbsolute(expanded)) throw new BridgeError(400, 'file must be an absolute path')
    if (extname(expanded).toLowerCase() !== '.pen') throw new BridgeError(400, 'file must end in .pen')
    const path = canonicalPath(expanded)
    if (sidebar !== undefined) this.requireSidebar(sidebar)
    if (!draft && !await stat(path).then(info => info.isFile(), () => false)) throw new BridgeError(404, `file not found: ${path}`)
    await this.releaseExpiredPanels()
    const existing = [...this.sessions.values()].find(session => session.canvas.file === path &&
      (sidebar === undefined ? session.unscoped : session.sidebars.has(sidebar)))
    if (existing) return existing
    if (!draft) await readDesign(path).catch(error => {
      throw new BridgeError(400, `not a readable .pen document: ${errorMessage(error)}`)
    })
    const canvas = new LiveCanvas(path, draft)
    const session = new CanvasSession(canvas).claim(sidebar)
    canvas.setPanel(sidebar !== undefined)
    canvas.publicUrl = `${this.baseUrl}/v1/canvas/${session.id}?host=browser#${canvas.token}`
    await this.registry.register(canvas)
    this.sessions.set(session.id, session)
    return session
  }

  get(sessionId: string) {
    const session = this.sessions.get(sessionId)
    if (!session) throw new BridgeError(404, 'canvas not found', 'canvas_session_changed')
    return session
  }

  authorization(token: string): string | undefined {
    if (equalToken(token, this.homeToken)) return undefined
    if (this.sidebars.has(token)) return token
    if ([...this.sessions.values()].some(session => equalToken(token, session.canvas.token))) return undefined
    throw new BridgeError(403, 'canvas token is missing or invalid')
  }

  async openFiles() {
    await this.releaseExpiredPanels()
    const [workspaces, routes] = await Promise.all([this.registry.workspaces(), this.registry.routes()])
    return new Set([
      ...[...this.sessions.values()].map(session => session.canvas.file), ...workspaces.flatMap(workspace => workspace.files),
      ...routes.filter(({ state }) => state.ready || state.panelReserved).map(({ state }) => state.file),
    ])
  }

  async close(sessionId: string, client?: unknown) {
    const session = this.get(sessionId)
    if (client !== undefined && session.sidebars.size) {
      if (session.clientSidebar === undefined && session.canvas.matchesClient(client)) {
        session.unscoped = false
        await session.canvas.detachClient('The bridge closed this canvas.', client)
        session.canvas.setPanel(true)
      }
      return
    }
    if (!await session.canvas.close('The bridge closed this canvas.', client)) return
    this.sessions.delete(session.id)
    this.registry.unregister(session.canvas)
  }

  async receive(session: CanvasSession, message: JsonObject, sidebar?: string) {
    return this.serial(async () => {
      if (message.action === 'release') {
        const client = message.client
        if ((sidebar === undefined || client != null) && (typeof client !== 'string' || !client)) {
          throw new BridgeError(400, 'a client identifier is required')
        }
        if (sidebar === undefined) await this.close(session.id, client)
        else await this.releaseSidebarCanvas(session, sidebar, client ?? undefined)
        return null
      }
      if (sidebar !== undefined && !session.sidebars.has(sidebar)) throw new BridgeError(404, 'PenX sidebar canvas has closed', 'canvas_session_changed')
      const value = await session.canvas.receive(message)
      session.claim(sidebar)
      session.clientSidebar = sidebar
      session.canvas.setPanel(sidebar !== undefined)
      return value
    })
  }

  list() { return [...this.sessions.values()].map(session => ({ id: session.id, ...session.status() })) }

  async closeAll() {
    this.stopping = true
    clearInterval(this.expiryTimer)
    await this.serial(async () => {
      for (const session of this.sessions.values()) await this.close(session.id)
      this.sidebars.clear()
      await this.registry.close()
    })
  }
}
