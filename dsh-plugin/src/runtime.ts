import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundledRuntime } from '../scripts/runtime-paths.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))

export function resolveBridgeRuntime() {
  const packaged = bundledRuntime(packageRoot)
  return {
    root: resolve(process.env.PENX_LOCAL_DIR || packaged?.root || dirname(resolve(packageRoot))),
    bundled: packaged !== undefined,
    script: join(packageRoot, 'lib/bridge.js'),
  }
}

export const name = 'dsh-penx-runtime'

export function apply(ctx: { provide(name: string, value: unknown): () => void }) {
  const { root } = resolveBridgeRuntime()
  ctx.provide('penxRuntime', {
    root,
    mcpCommand: process.execPath,
    mcpArgs: [join(packageRoot, 'lib/mcp.js'), root],
    mcpEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
  })
}
