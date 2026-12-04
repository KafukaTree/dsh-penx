/** Validation of the loose JSON arguments the bridge host tools receive. */
import { isObject, type JsonObject } from '../mcp-document'
import { BridgeError } from './errors'

export function stringArgument(args: JsonObject, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || value.length === 0) throw new BridgeError(400, `${name} must be a non-empty string`)
  return value
}

export function listArgument(args: JsonObject, name: string, optional = false): string[] {
  const value = args[name]
  if (optional && value == null) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new BridgeError(400, `${name} must be a list of strings`)
  }
  return value as string[]
}

export function booleanArgument(args: JsonObject, name: string): boolean {
  if (!Object.hasOwn(args, name)) return false
  const value = args[name]
  if (typeof value !== 'boolean') throw new BridgeError(400, `${name} must be a boolean`)
  return value
}

export function objectArgument(value: unknown, message: string): JsonObject {
  if (!isObject(value)) throw new BridgeError(400, message)
  return value
}
