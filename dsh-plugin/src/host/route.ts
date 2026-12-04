/**
 * The same-origin JSON surface the client half calls under /dsh-penx. It relays to
 * the bridge process and answers the few questions DSH itself can settle.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { McpManager, PenxMcpStatus } from '../dsh-host-api'
import type { BridgeProcess } from './bridge-process'

const MAX_BODY = 1_000_000

export interface RouteDeps {
  route: string
  bundled: boolean
  bridge: BridgeProcess
  mcpManager(): McpManager | undefined
}

function guarded(request: IncomingMessage): boolean {
  if (request.headers['x-dsh-penx'] !== '1') return false
  const site = request.headers['sec-fetch-site']
  return typeof site !== 'string' || site === 'same-origin' || site === 'none'
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(body)
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        rejectBody(new Error('request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    request.on('error', rejectBody)
  })
}

export function createRouteHandler(deps: RouteDeps): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const { route, bundled, bridge, mcpManager } = deps

  return async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!guarded(request)) {
        sendJson(response, 403, { error: 'missing dsh-penx request header' })
        return
      }
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname !== route && !url.pathname.startsWith(`${route}/`)) {
        sendJson(response, 404, { error: 'not found' })
        return
      }
      let suffix = url.pathname.slice(route.length)
      if (!suffix.startsWith('/')) suffix = `/${suffix}`

      if (suffix === '/mcp-status' && request.method === 'GET') {
        const manager = mcpManager()
        const entry = manager?.list().find(item => item.name === 'penx-local' && item.configured)
        const state: PenxMcpStatus = entry === undefined ? { state: bundled && manager ? 'unavailable' : 'managed' }
          : entry.status.state === 'connected' && typeof entry.status.toolCount === 'number'
            ? { state: 'available', toolCount: entry.status.toolCount }
            : { state: 'unavailable' }
        sendJson(response, 200, state)
        return
      }

      if (suffix === '/health' && request.method === 'GET') {
        try {
          const running = await bridge.ensure()
          sendJson(response, 200, { ok: true, bridge: running.baseUrl, pid: running.pid })
        } catch (error) {
          sendJson(response, 503, { error: error instanceof Error ? error.message : String(error) })
        }
        return
      }

      if (suffix === '/home' && request.method === 'POST') {
        const running = await bridge.ensure()
        const { baseUrl, homeToken } = running
        if (typeof homeToken !== 'string' || homeToken === '') {
          throw new Error('dsh-penx: bridge did not report its home token')
        }
        const homeUrl = new URL('/v1/home?host=browser', baseUrl)
        const sidebar = request.headers['x-dsh-penx-sidebar']
        if (typeof sidebar === 'string') {
          const opened = await fetch(new URL('/v1/sidebar', baseUrl), {
            method: 'POST', headers: { authorization: `Bearer ${homeToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ token: sidebar }),
          })
          const { token, viewId } = await opened.json() as { token?: unknown; viewId?: unknown }
          if (!opened.ok || typeof token !== 'string' || typeof viewId !== 'string') {
            throw new Error('dsh-penx: bridge did not open the sidebar')
          }
          homeUrl.searchParams.set('viewId', viewId)
          homeUrl.hash = token
          sendJson(response, 200, { url: homeUrl.href, sidebarToken: token })
        } else {
          homeUrl.hash = homeToken
          sendJson(response, 200, { url: homeUrl.href })
        }
        return
      }

      if (suffix === '/open' && request.method === 'POST') {
        const body = JSON.parse(await readBody(request)) as { file?: unknown }
        if (typeof body.file !== 'string' || body.file === '') {
          sendJson(response, 400, { error: 'file is required' })
          return
        }
        const answer = await bridge.forward('/v1/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ file: body.file }),
        })
        sendJson(response, answer.status, answer.payload)
        return
      }

      if (suffix === '/close' && request.method === 'POST') {
        const body = JSON.parse(await readBody(request)) as { canvasId?: unknown; sidebarToken?: unknown }
        if (typeof body.sidebarToken === 'string' && body.sidebarToken !== '') {
          const running = bridge.current()
          if (running === undefined) {
            sendJson(response, 200, { ok: true })
            return
          }
          const closed = await fetch(new URL('/v1/sidebar', running.baseUrl), {
            method: 'DELETE',
            headers: { authorization: `Bearer ${running.homeToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ token: body.sidebarToken }),
          })
          sendJson(response, closed.status, await closed.json())
          return
        }
        const answer = await bridge.forward('/v1/close', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ canvasId: body.canvasId }),
        })
        sendJson(response, answer.status, answer.payload)
        return
      }

      if (suffix === '/canvases' && request.method === 'GET') {
        const answer = await bridge.forward('/v1/canvases', {})
        sendJson(response, answer.status, answer.payload)
        return
      }

      if (suffix === '/status' && request.method === 'GET') {
        const answer = await bridge.forward(`/v1/status${url.search}`, {})
        sendJson(response, answer.status, answer.payload)
        return
      }

      sendJson(response, 404, { error: 'not found' })
    } catch (error) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
