import { randomBytes } from 'node:crypto'
import { isObject } from './mcp-document'

const worker = randomBytes(4).toString('hex')

export function actorLabel(value: unknown, limit: number): string {
  return typeof value === 'string' ? Array.from(value.trim().replace(/\s+/gu, ' ')).slice(0, limit).join('') : ''
}

export function liveActor(value: unknown): Record<string, string> {
  const supplied = isObject(value) ? value : {}
  const name = actorLabel(supplied.name, 48)
  const actor: Record<string, string> = {
    id: actorLabel(supplied.id, 72) || `${worker}/${name}`,
    name: name || `Agent ${worker.slice(0, 4).toUpperCase()}`,
  }
  for (const key of ['model', 'role']) {
    const detail = actorLabel(supplied[key], 64)
    if (detail) actor[key] = detail
  }
  return actor
}
