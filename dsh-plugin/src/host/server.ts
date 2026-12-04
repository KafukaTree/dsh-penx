import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { isObject, type JsonObject } from '../mcp-document'
import { readStylePreview, readSystemPreview } from './catalog'
import { exportContentType, readExportFile } from './export-preview'
import { type Registry } from './registry'
import { BridgeError, CANVAS_BODY_LIMIT, equalToken, errorMessage, objectArgument } from './shared'
import { BridgeState, type CanvasSession } from './state'
import { HostTools } from './tools'
import { rememberRecent } from './workspace'

const maxBody = 1_000_000
const version = '1.0'

function send(response: ServerResponse, status: number, data: Buffer, type: string) {
  response.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': data.length,
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
  response.end(data)
}

function json(response: ServerResponse, status: number, value: JsonObject) {
  send(response, status, Buffer.from(JSON.stringify(value)), 'application/json')
}

async function readJson(request: IncomingMessage, limit = maxBody, invalidSizeStatus = 400): Promise<JsonObject> {
  const chunks: Buffer[] = []
  let length = 0
  const invalidSize = () => new BridgeError(invalidSizeStatus, limit === CANVAS_BODY_LIMIT
    ? '画布请求超过 32 MiB，无法保存或传输。' : 'request body is too large')
  if (Number(request.headers['content-length']) > limit) throw invalidSize()
  return new Promise((resolve, reject) => {
    request.on('data', (chunk: Buffer) => {
      if (length > limit) return
      length += chunk.length
      if (length > limit) {
        chunks.length = 0
        reject(invalidSize())
      } else chunks.push(chunk)
    })
    request.on('error', reject)
    request.on('end', () => {
      if (length === 0) return reject(new BridgeError(400, 'request body is empty'))
      if (length > limit) return
      let value: unknown
      try { value = JSON.parse(Buffer.concat(chunks, length).toString('utf8')) }
      catch { return reject(new BridgeError(400, 'request body must be JSON')) }
      if (!isObject(value)) return reject(new BridgeError(400, 'request body must be a JSON object'))
      resolve(value)
    })
  })
}

function required(value: unknown, field: string) {
  if (typeof value !== 'string' || !value) throw new BridgeError(400, `${field} is required`)
  return value
}

function bearer(request: IncomingMessage) {
  const authorization = request.headers.authorization ?? ''
  return authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
}

function checkOrigin(state: BridgeState, request: IncomingMessage) {
  const origin = request.headers.origin
  if (origin !== undefined && origin !== state.baseUrl) throw new BridgeError(403, 'origin does not match this bridge')
}

async function receive(state: BridgeState, session: CanvasSession, request: IncomingMessage, standalone: boolean) {
  checkOrigin(state, request)
  if (standalone && request.headers.origin === undefined) throw new BridgeError(403, 'origin does not match this bridge')
  if (!equalToken(bearer(request), session.canvas.token)) throw new BridgeError(403, 'canvas token is missing or invalid')
  const body = await readJson(request, CANVAS_BODY_LIMIT, 413)
  const message = objectArgument(Object.hasOwn(body, 'message') ? body.message : body, 'message must be an object')
  const header = request.headers['x-penx-sidebar']
  const sidebar = typeof header === 'string' ? header : undefined
  const { canvas } = session
  const wasDraft = canvas.draft
  let value: unknown
  try {
    value = message.action === 'release' || message.action === 'load'
      ? await state.receive(session, message, sidebar) : await canvas.receive(message)
  } catch (error) {
    if (error instanceof BridgeError) throw error
    throw new BridgeError(409, errorMessage(error))
  }
  if (((message.action === 'ready' || message.action === 'focus') && message.active === true && !canvas.draft)
    || ((message.action === 'save' || message.action === 'history') && wasDraft && !canvas.draft)) {
    await rememberRecent(canvas.file).catch(() => {})
  }
  return { value }
}

export interface RunningBridge {
  state: BridgeState
  server: Server
  handshake: { ok: true; version: string; pid: number; baseUrl: string; homeToken: string }
  close(): Promise<void>
}

export async function startBridge(root: string, options: { host?: string; port?: number; registry?: Registry; standalone?: boolean } = {}): Promise<RunningBridge> {
  const { host = '127.0.0.1', port = 0 } = options
  if (!(isIP(host) === 4 && host.startsWith('127.')) && host !== '::1') throw new Error('The PenX bridge must listen on loopback.')
  const page = await readFile(join(root, 'penx_live.html'))
  const state = new BridgeState(root, options.registry)
  const tools = new HostTools(state)
  const server = createServer((request, response) => {
    void dispatch(request, response).catch(error => {
      request.resume()
      if (!response.destroyed) {
        if (response.headersSent) response.destroy()
        else json(response, error instanceof BridgeError ? error.status : 500, {
          error: errorMessage(error), ...(error instanceof BridgeError && error.code && { code: error.code }),
        })
      }
    })
  })
  async function dispatch(request: IncomingMessage, response: ServerResponse) {
    const base = new URL(state.baseUrl)
    if (request.headers.host !== base.host) throw new BridgeError(403, 'host does not match this bridge')
    const url = new URL(request.url ?? '/', base)
    const parts = url.pathname.split('/').filter(Boolean)
    const method = request.method
    const sendJson = (payload: JsonObject) => json(response, 200, payload)
    const sendPage = () => send(response, 200, page, 'text/html')
    if (parts.join('/') === 'health' && method === 'GET') {
      return sendJson({ ok: true, version, pid: process.pid, baseUrl: state.baseUrl, canvases: state.sessions.size })
    }
    if (parts[0] !== 'v1') throw new BridgeError(404, 'not found')
    if (parts.length === 2) {
      const route = parts[1]
      if (route === 'home' && method === 'GET') return sendPage()
      if (route === 'canvases' && method === 'GET') return sendJson({ canvases: state.list() })
      if (route === 'status' && method === 'GET') return sendJson(state.get(required(url.searchParams.get('canvasId'), 'canvasId')).status())
      if (route === 'sidebar' && (method === 'POST' || method === 'DELETE')) {
        checkOrigin(state, request)
        if (!equalToken(bearer(request), state.homeToken)) throw new BridgeError(403, 'home token is missing or invalid')
        const token = required((await readJson(request)).token, 'sidebar token')
        if (method === 'POST') return sendJson(state.openSidebar(token))
        await tools.closeSidebar(token)
        return sendJson({ ok: true })
      }
      if (route === 'host' && method === 'POST') {
        checkOrigin(state, request)
        const sidebar = state.authorization(bearer(request))
        const body = await readJson(request)
        const name = required(body.name, 'name')
        const args = objectArgument(Object.hasOwn(body, 'arguments') ? body.arguments : {}, 'arguments must be an object')
        if (name === 'live_canvas_thumbnails' && request.headers.accept === 'application/x-ndjson') {
          const headers = () => {
            if (!response.headersSent) response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8',
              'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
          }
          await tools.thumbnails(args, (file, result) => {
            if (response.destroyed) return
            headers()
            response.write(JSON.stringify([file, result]) + '\n')
          })
          if (!response.destroyed) {
            headers()
            response.end()
          }
          return
        }
        return sendJson({ result: await tools.dispatch(name, args, sidebar) })
      }
      if (route === 'open' && method === 'POST') {
        checkOrigin(state, request)
        const file = required((await readJson(request)).file, 'file')
        const session = await state.serial(() => state.open(file))
        return sendJson({ id: session.id, url: session.canvas.publicUrl, status: session.status() })
      }
      if (route === 'close' && method === 'POST') {
        checkOrigin(state, request)
        const id = required((await readJson(request)).canvasId, 'canvasId')
        await state.serial(() => state.close(id))
        return sendJson({ ok: true })
      }
    }
    if (parts[1] === 'design-system-preview' && parts.length === 3 && method === 'GET') {
      checkOrigin(state, request)
      state.authorization(bearer(request))
      const image = await readSystemPreview(root, parts[2]!)
      if (!image) throw new BridgeError(404, 'design system preview not found')
      response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': image.length,
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' })
      return response.end(image)
    }
    if (parts[1] === 'style-preview' && parts.length === 4 && method === 'GET') {
      checkOrigin(state, request)
      let id: string
      try { id = decodeURIComponent(parts[2]!) }
      catch { throw new BridgeError(404, 'style preview not found') }
      const image = await readStylePreview(root, id, parts[3]!)
      if (!image) throw new BridgeError(404, 'style preview not found')
      response.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': image.length,
        'Cache-Control': 'private, max-age=3600', 'Cross-Origin-Resource-Policy': 'same-origin' })
      return response.end(image)
    }
    if (parts[1] === 'export' && parts[2] && method === 'GET') {
      let relative: string
      try { relative = parts.slice(3).map(part => decodeURIComponent(part)).join('/') }
      catch { throw new BridgeError(404, 'export file not found') }
      const file = await readExportFile(parts[2], relative)
      if (!file) throw new BridgeError(404, 'export file not found')
      response.writeHead(200, { 'Content-Type': exportContentType(file.path), 'Content-Length': file.bytes.length,
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' })
      return response.end(file.bytes)
    }
    if (parts[1] === 'canvas' && parts[2]) {
      const session = state.get(parts[2])
      if (parts.length === 3 && method === 'GET') return sendPage()
      if (parts.length === 3 && method === 'DELETE') {
        checkOrigin(state, request)
        await state.serial(() => state.close(session.id))
        return sendJson({ ok: true })
      }
      if (parts.length === 4 && parts[3] === 'status' && method === 'GET') return sendJson(session.status())
      if (parts.length === 4 && parts[3] === 'bridge' && method === 'POST') return sendJson(await receive(state, session, request, options.standalone === true))
    }
    throw new BridgeError(404, 'not found')
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo
      state.baseUrl = `http://${isIP(host) === 6 ? `[${host}]` : host}:${address.port}`
      server.off('error', reject)
      resolve()
    })
  })
  if (options.standalone) server.unref()
  let stopping: Promise<void> | undefined
  return {
    state, server, handshake: { ok: true, version, pid: process.pid, baseUrl: state.baseUrl, homeToken: state.homeToken },
    close() {
      stopping ??= (async () => {
        tools.close()
        const stopped = new Promise<void>(resolve => server.close(() => resolve()))
        server.closeAllConnections()
        await state.closeAll()
        await stopped
      })()
      return stopping
    },
  }
}
