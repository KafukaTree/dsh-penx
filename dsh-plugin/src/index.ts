/**
 * dsh-penx host half.
 *
 * Wires DSH services to the PenX bridge: it resolves where the bridge lives, owns
 * one bridge process, mounts the /dsh-penx route, and contributes the agent
 * guidance. The route table lives in `host/route.ts` and the process lifecycle in
 * `host/bridge-process.ts`.
 */
import { resolveBridgeRuntime } from './runtime'
import type { HostContext } from './dsh-host-api'
import { createBridgeProcess } from './host/bridge-process'
import { createRouteHandler } from './host/route'
import { GUIDANCE } from './host/guidance'

const name = 'dsh-penx'
const inject = ['webServer', 'systemPrompt']
const ROUTE = '/dsh-penx'

function missing(service: string): Error {
  return new Error(`dsh-penx: the composition provides no "${service}"; this plugin cannot mount without it`)
}

function apply(ctx: HostContext): void {
  const webServer = ctx.get('webServer')
  const systemPrompt = ctx.get('systemPrompt')
  if (webServer === undefined) throw missing('webServer')
  if (systemPrompt === undefined) throw missing('systemPrompt')

  const runtime = resolveBridgeRuntime()
  const bridge = createBridgeProcess(runtime)
  const handler = createRouteHandler({
    route: ROUTE,
    bundled: runtime.bundled,
    bridge,
    mcpManager: () => ctx.get('mcpManager'),
  })

  ctx.effect(() => webServer.register({ kind: 'prefix', path: ROUTE, handler }), 'dsh-penx: bridge route')
  ctx.effect(() => systemPrompt.section({
    name: 'dsh-penx:live-canvas',
    order: 8991,
    text: GUIDANCE,
    stable: true,
  }), 'dsh-penx: guidance')
  ctx.effect(() => {
    const prewarm = setImmediate(() => { void bridge.ensure().catch(() => {}) })
    return () => {
      clearImmediate(prewarm)
      bridge.dispose()
    }
  }, 'dsh-penx: bridge process')
}

export { apply, inject, name }
