/**
 * The DSH Host plugin API this plugin calls, declared by hand.
 *
 * The Host packages are bundled with the app rather than published, so there are no
 * installable types. These shapes mirror the calls the plugin makes; the official
 * Host plugins call the same services through the same `ctx.get` / `ctx.effect` path.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export interface WebServerRoute {
  readonly kind: 'prefix'
  readonly path: string
  readonly handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
}

export interface WebServer {
  register(route: WebServerRoute): () => void
}

export interface SystemPromptSection {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly stable?: boolean
}

export interface SystemPrompt {
  section(section: SystemPromptSection): () => void
}

export type EffectCleanup = () => void

export interface McpManager {
  list(): readonly {
    readonly name: string
    readonly configured: boolean
    readonly status: { readonly state: string; readonly toolCount?: number }
  }[]
}

export type PenxMcpStatus =
  | { readonly state: 'managed' | 'unavailable' }
  | { readonly state: 'available'; readonly toolCount: number }

export interface HostContext {
  get(service: 'mcpManager'): McpManager | undefined
  get(service: 'webServer'): WebServer | undefined
  get(service: 'systemPrompt'): SystemPrompt | undefined
  effect(callback: () => EffectCleanup | void, label?: string): void
}
