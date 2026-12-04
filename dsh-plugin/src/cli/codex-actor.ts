import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { glob } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { actorLabel } from '../actor'
import { isObject } from '../mcp-document'

function threadId(value: string): string | undefined {
  const hex = value.replace(/^urn:uuid:/u, '').replace(/^\{|\}$/gu, '').replaceAll('-', '').toLowerCase()
  return hex.match(/^([\da-f]{8})([\da-f]{4})([\da-f]{4})([\da-f]{4})([\da-f]{12})$/u)?.slice(1).join('-')
}

export async function currentCodexActor(): Promise<Record<string, string>> {
  const thread = threadId(process.env.CODEX_THREAD_ID ?? '')
  if (!thread) return {}

  const id = createHash('sha256').update(thread).digest('hex').slice(0, 12)
  const actor: Record<string, string> = { id, name: `Codex · ${id.slice(0, 4).toUpperCase()}` }
  const cwd = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions')
  try {
    for await (const rollout of glob(`*/*/*/*-${thread}.jsonl`, { cwd })) {
      const source = createReadStream(join(cwd, rollout), 'utf8')
      try {
        for await (const line of createInterface({ input: source, crlfDelay: Infinity })) {
          if (!/"(?:session_meta|turn_context)"/u.test(line.slice(0, 256))) continue
          let event: unknown
          try {
            event = JSON.parse(line)
          } catch {
            continue
          }
          if (!isObject(event) || !isObject(event.payload)) continue
          const payload = event.payload
          if (event.type === 'session_meta') {
            const nickname = actorLabel(payload.agent_nickname, 48)
            if (nickname) actor.name = nickname
            const subagent = isObject(payload.source) ? payload.source.subagent : undefined
            const spawn = isObject(subagent) ? subagent.thread_spawn : undefined
            const role = isObject(spawn) ? actorLabel(spawn.agent_role, 64) : ''
            if (role) actor.role = role
          } else if (event.type === 'turn_context') {
            const model = actorLabel(payload.model, 64)
            if (model) actor.model = model
            else delete actor.model
          }
        }
      } finally {
        source.destroy()
      }
      break
    }
  } catch {
    // The thread identifier is still useful when its rollout is unavailable.
  }
  return actor
}
