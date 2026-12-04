import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'

const limit = 16
const entries = new Map<string, { directory: string; createdAt: number }>()

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.avif': 'image/avif', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}

export function exportContentType(file: string) {
  return types[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/** Publish an exported bundle behind an unguessable token so the panel can preview it. */
export function registerExport(directory: string) {
  const token = randomUUID()
  entries.set(token, { directory, createdAt: Date.now() })
  while (entries.size > limit) entries.delete(entries.keys().next().value!)
  return token
}

export async function readExportFile(token: string, relative: string) {
  const entry = entries.get(token)
  if (!entry) return null
  const root = await realpath(entry.directory).catch(() => null)
  if (!root) return null
  const target = normalize(join(root, relative))
  if (target !== root && !target.startsWith(root + sep)) return null
  const info = await stat(target).catch(() => null)
  if (!info) return null
  const file = await realpath(info.isDirectory() ? join(target, 'index.html') : target).catch(() => null)
  if (!file || (file !== root && !file.startsWith(root + sep))) return null
  const data = await stat(file).catch(() => null)
  if (!data?.isFile()) return null
  return { path: file, bytes: await readFile(file) }
}
