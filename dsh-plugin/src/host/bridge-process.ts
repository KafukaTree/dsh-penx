/**
 * Owns the single Node bridge process behind the /dsh-penx route: spawn, first-line
 * handshake, request forwarding, and teardown. No HTTP routing lives here.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

export interface BridgeHandshake {
  ok: boolean
  version?: string
  pid?: number
  baseUrl: string
  homeToken?: string
}

export interface BridgeRuntime {
  root: string
  bundled: boolean
  script: string
}

export interface BridgeProcess {
  /** Resolve the live handshake, spawning the bridge on first use. */
  ensure(): Promise<BridgeHandshake>
  /** The handshake if the bridge is currently running, without starting it. */
  current(): BridgeHandshake | undefined
  /** Relay a bridge request and decode its JSON body. */
  forward(pathname: string, init?: RequestInit): Promise<{ status: number; payload: unknown }>
  /** Mark the process disposed and stop the child. */
  dispose(): void
}

const START_TIMEOUT_MS = 10_000

export function createBridgeProcess(runtime: BridgeRuntime): BridgeProcess {
  let child: ReturnType<typeof spawn> | undefined
  let bridge: BridgeHandshake | undefined
  let starting: Promise<BridgeHandshake> | undefined
  let disposed = false

  function stop(): void {
    const running = child
    child = undefined
    bridge = undefined
    running?.kill('SIGTERM')
  }

  async function ensure(): Promise<BridgeHandshake> {
    if (disposed) throw new Error('dsh-penx: bridge is disposed')
    if (bridge !== undefined) return bridge
    if (starting !== undefined) return starting
    starting = (async () => {
      if (!existsSync(runtime.script)) throw new Error(`dsh-penx: bridge not found at ${runtime.script}`)
      const spawned = spawn(process.execPath, [runtime.script, runtime.root, '--port', '0'], {
        cwd: runtime.root,
        env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child = spawned
      spawned.stderr.on('data', (chunk: Buffer) => {
        if (bridge !== undefined && spawned === child) {
          const text = chunk.toString().trim()
          if (text !== '') console.error(`[dsh-penx] ${text}`)
        }
      })
      const first = await new Promise<string>((resolveLine, rejectLine) => {
        let buffer = ''
        const timer = setTimeout(() => {
          finish()
          rejectLine(new Error('dsh-penx: bridge did not report its URL within 10s'))
        }, START_TIMEOUT_MS)
        const finish = () => {
          clearTimeout(timer)
          spawned.stdout.off('data', onData)
        }
        const onData = (chunk: string) => {
          buffer += chunk
          const newline = buffer.indexOf('\n')
          if (newline >= 0) {
            finish()
            resolveLine(buffer.slice(0, newline).trim())
          }
        }
        const failed = (error: Error) => {
          finish()
          if (spawned === child) {
            child = undefined
            bridge = undefined
          }
          rejectLine(error)
        }
        spawned.stdout.setEncoding('utf8')
        spawned.stdout.on('data', onData)
        spawned.on('error', failed)
        spawned.once('exit', code => failed(new Error(`dsh-penx: bridge exited with code ${code ?? 'unknown'}`)))
      })
      let parsed: BridgeHandshake
      try {
        parsed = JSON.parse(first) as BridgeHandshake
      } catch {
        throw new Error('dsh-penx: bridge returned invalid JSON on startup')
      }
      if (!parsed?.ok || typeof parsed.baseUrl !== 'string') {
        throw new Error('dsh-penx: bridge returned an invalid startup line')
      }
      if (spawned !== child) throw new Error('dsh-penx: bridge stopped during startup')
      bridge = parsed
      return parsed
    })().catch(error => {
      stop()
      throw error
    }).finally(() => {
      starting = undefined
    })
    return starting
  }

  async function forward(pathname: string, init: RequestInit = {}): Promise<{ status: number; payload: unknown }> {
    const running = await ensure()
    const response = await fetch(running.baseUrl + pathname, init)
    const text = await response.text()
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      payload = { error: text || `bridge returned ${response.status}` }
    }
    return { status: response.status, payload }
  }

  return {
    ensure,
    current: () => bridge,
    forward,
    dispose: () => {
      disposed = true
      stop()
    },
  }
}
