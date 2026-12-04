import { readFile } from 'node:fs/promises'
import { Agent, get } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isObject, type JsonObject } from '../mcp-document'
import { importPageState, validatePageSelector } from './page-state'

const discoveryLimit = 2 * 1024 * 1024
const messageLimit = 66 * 1024 * 1024
const targetId = /^[A-Za-z0-9_-]{1,128}$/u
const forbiddenSchemes = new Set(['about:', 'blob:', 'chrome:', 'chrome-extension:', 'chrome-untrusted:', 'data:', 'devtools:', 'javascript:', 'view-source:'])
// A private agent keeps discovery and WebSocket upgrades off environment proxies.
const loopbackAgent = new Agent({ keepAlive: false })

type CaptureSocket = Pick<WebSocket, 'readyState' | 'send' | 'addEventListener' | 'removeEventListener'> & { terminate(): void }
type CaptureSocketConstructor = {
  new(url: URL, options: { agent: Agent; maxPayload: number; perMessageDeflate: boolean }): CaptureSocket
  OPEN: number
}

function loopbackOrigins(value: unknown): URL[] {
  const authority = typeof value === 'string' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/iu.exec(value)
  if (!authority || Number(authority[2]) === 0 || Number(authority[2]) > 65535 || value !== authority[0]) {
    throw new Error('electron_endpoint must be an HTTP loopback origin with an explicit port (127.0.0.1, localhost, or [::1]).')
  }
  const host = authority[1]!.toLowerCase()
  // Resolve localhost without DNS and keep subsequent requests on the same address.
  return (host === 'localhost' ? ['127.0.0.1', '[::1]'] : [host]).map(address => new URL(`http://${address}:${authority[2]}/`))
}

function readDiscovery(origin: URL, signal: AbortSignal, path: '/json/version' | '/json/list'): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = get(new URL(path, origin), { agent: loopbackAgent, signal }, response => {
      if (response.statusCode !== 200) {
        response.destroy()
        reject(new Error('The Electron endpoint did not return the requested DevTools discovery document.'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        if ((size += chunk.length) > discoveryLimit) {
          response.destroy(new Error('The Electron discovery document exceeds its size limit.'))
          return
        }
        chunks.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch { reject(new Error('The Electron endpoint returned invalid DevTools discovery JSON.')) }
      })
    })
    request.once('error', reject)
  })
}

function rendererTarget(value: unknown) {
  if (!isObject(value) || value.type !== 'page' || typeof value.id !== 'string' || !targetId.test(value.id) ||
      typeof value.url !== 'string' || value.url.length > 8192 || typeof value.webSocketDebuggerUrl !== 'string') return
  let url: URL, socket: URL
  try { url = new URL(value.url); socket = new URL(value.webSocketDebuggerUrl) }
  catch { return }
  if (forbiddenSchemes.has(url.protocol) || socket.protocol !== 'ws:' || socket.pathname !== `/devtools/page/${value.id}` ||
      socket.username || socket.password || socket.search || socket.hash) return
  url.username = url.password = url.search = url.hash = ''
  return { target_id: value.id, title: typeof value.title === 'string' ? value.title.slice(0, 256) : '', url: url.href }
}

async function discover(endpoint: unknown, signal?: AbortSignal) {
  const origins = loopbackOrigins(endpoint)
  for (const [index, origin] of origins.entries()) {
    const timeout = AbortSignal.timeout(5000)
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout
    let version: unknown
    try { version = await readDiscovery(origin, requestSignal, '/json/version') }
    catch (error) {
      signal?.throwIfAborted()
      if (index + 1 < origins.length && (error as NodeJS.ErrnoException).code === 'ECONNREFUSED') continue
      if (error instanceof Error && error.message.startsWith('The Electron')) throw error
      throw new Error('Could not reach the Electron DevTools endpoint. Check the provided loopback port and the development app’s debugging settings.')
    }
    if (!isObject(version) || ![version.Browser, version['User-Agent']].some(value => typeof value === 'string' && /\bElectron\/\d+/u.test(value))) {
      throw new Error('The supplied DevTools endpoint does not identify itself as Electron.')
    }
    const value = await readDiscovery(origin, requestSignal, '/json/list')
    if (!Array.isArray(value)) throw new Error('The Electron endpoint returned an invalid renderer target list.')
    return { origin, targets: value.map(rendererTarget).filter(target => target !== undefined) }
  }
  throw new Error('The Electron DevTools endpoint could not be reached.')
}

export async function listElectronWindows(endpoint: unknown, signal?: AbortSignal) {
  const { targets } = await discover(endpoint, signal)
  return { source: 'electron' as const, targets }
}

async function captureRenderer(origin: URL, id: string, script: string, selector: string | undefined, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(45_000)
  const captureSignal = signal ? AbortSignal.any([timeout, signal]) : timeout
  captureSignal.throwIfAborted()
  const socketUrl = new URL(`/devtools/page/${id}`, origin)
  socketUrl.protocol = 'ws:'
  // Use the existing Playwright transport so the upgrade can use the same direct agent and bound the incoming frame size.
  const { ws: DirectSocket } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle') as { ws: CaptureSocketConstructor }
  const socket = new DirectSocket(socketUrl, { agent: loopbackAgent, maxPayload: messageLimit, perMessageDeflate: false })
  socket.addEventListener('error', () => { /* exchange handles errors while awaiting a reply; teardown can also emit one. */ })
  let requestId = 0

  function exchange(send?: { method: string; params?: JsonObject }): Promise<JsonObject> {
    const id = ++requestId
    return new Promise((resolve, reject) => {
      const closed = () => finish(new Error('Lost the Electron renderer connection. List the windows again and retry with its current target_id.'))
      const aborted = () => finish(signal?.aborted ? signal.reason : new Error('Timed out while capturing the Electron renderer.'))
      const opened = () => finish(null, {})
      const reply = (event: MessageEvent) => {
        if (typeof event.data !== 'string' || event.data.length > messageLimit) {
          finish(new Error('The Electron renderer returned an invalid or oversized response.'))
          return
        }
        let result: unknown
        try { result = JSON.parse(event.data) }
        catch { finish(new Error('The Electron renderer returned invalid DevTools JSON.')); return }
        if (!isObject(result) || result.id !== id) return
        if (!isObject(result.result)) finish(new Error('The renderer rejected the capture request. Check the selected window and retry.'))
        else finish(null, result.result)
      }
      function finish(error: unknown, result?: JsonObject) {
        socket.removeEventListener('open', opened)
        socket.removeEventListener('message', reply)
        socket.removeEventListener('error', closed)
        socket.removeEventListener('close', closed)
        captureSignal.removeEventListener('abort', aborted)
        if (result) resolve(result)
        else reject(error)
      }
      if (captureSignal.aborted) { aborted(); return }
      socket.addEventListener('error', closed)
      socket.addEventListener('close', closed)
      captureSignal.addEventListener('abort', aborted, { once: true })
      if (!send) socket.addEventListener('open', opened, { once: true })
      else if (socket.readyState !== DirectSocket.OPEN) closed()
      else {
        socket.addEventListener('message', reply)
        try { socket.send(JSON.stringify({ id, ...send })) }
        catch { closed() }
      }
    })
  }

  try {
    await exchange()
    const { frameTree } = await exchange({ method: 'Page.getFrameTree' })
    if (!isObject(frameTree) || !isObject(frameTree.frame) || typeof frameTree.frame.id !== 'string') {
      throw new Error('The Electron renderer does not have a main document available for capture.')
    }
    const { executionContextId } = await exchange({ method: 'Page.createIsolatedWorld', params: { frameId: frameTree.frame.id, worldName: 'PenX UI capture' } })
    if (typeof executionContextId !== 'number') throw new Error('The Electron renderer did not create an isolated capture context.')
    const capture = selector
      ? `globalThis.penxPageCapture.captureSelection(${JSON.stringify(selector)}, { scroll: false })`
      : 'globalThis.penxPageCapture.capture({ signal: AbortSignal.timeout(30000) })'
    const result = await exchange({ method: 'Runtime.evaluate', params: {
      expression: `(async () => {\n${script}\ntry { return await ${capture} } finally { delete globalThis.penxPageCapture }\n})()`,
      contextId: executionContextId, awaitPromise: true, returnByValue: true,
    } })
    if (result.exceptionDetails || !isObject(result.result) || !isObject(result.result.value)) {
      throw new Error('Could not capture the Electron document. Check that the selected window still shows a rendered page.')
    }
    return result.result.value
  } finally {
    // This connection is scoped to one renderer. Closing it leaves the window and other clients intact.
    socket.terminate()
  }
}

export async function importElectronWindow(root: string, options: {
  endpoint: unknown; target: unknown; selector?: unknown; expectedText?: string; out: string; signal?: AbortSignal
}) {
  if (typeof options.target !== 'string' || !targetId.test(options.target)) {
    throw new Error('target_id must be a renderer ID returned by list_page_states for this electron_endpoint.')
  }
  const { target, out, expectedText, signal } = options
  const selector = validatePageSelector(options.selector)
  const { origin, targets } = await discover(options.endpoint, signal)
  if (targets.filter(renderer => renderer.target_id === target).length !== 1) {
    throw new Error('target_id is not a current Electron renderer. Call list_page_states again for this endpoint.')
  }
  const script = await readFile(join(root, 'pen-import/current-page.js'), 'utf8')
  const result = await captureRenderer(origin, target, script, selector, signal)
  const board = await importPageState(root, {
    capture: selector ? result.envelope ?? null : result, selection: selector ? result : undefined,
    selector, out, expectedText, signal,
  })
  return { ...board, source: 'electron' as const, target_id: target }
}
