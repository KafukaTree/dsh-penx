/**
 * Barrel for the host layer's small shared helpers. Each concern now lives in its
 * own module (`errors`, `paths`, `tokens`, `constants`, `arguments`, `queue`); import
 * from here so call sites stay stable.
 */
export * from './errors'
export * from './paths'
export * from './tokens'
export * from './constants'
export * from './arguments'
export * from './queue'
export { DOC_VERSION } from '../design/document'
export { historyFolder, isSnapshot } from '../mcp-document'
export { actorLabel as label, liveActor } from '../actor'
