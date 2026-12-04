import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { exportContentType } from './export-preview'

export type PrepareComponentPreview = (stagingDirectory: string, page: string) => Promise<(directory: string) => string>

function sameFile(current: BigIntStats, original: BigIntStats) {
  return current.isFile() && current.dev === original.dev && current.ino === original.ino
    && current.size === original.size && current.mtimeNs === original.mtimeNs
}

async function bundleFiles(directory: string) {
  const files = new Map<string, BigIntStats>()
  for (const prefix of ['', 'assets/']) {
    for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      const relative = prefix + entry.name
      files.set(relative, await lstat(join(directory, relative), { bigint: true }))
    }
  }
  return files
}

export function createComponentPreview() {
  const host = '127.0.0.1'
  const bundles = new Map<string, { directory: string; files: Map<string, BigIntStats> }>()
  let started: Promise<URL> | undefined
  let closed = false

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => {
      if (response.headersSent) response.destroy()
      else response.writeHead(404).end()
    })
  })

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const base = await started
    if (!base || request.headers.host !== base.host) return response.writeHead(403).end()
    if (request.method !== 'GET' && request.method !== 'HEAD') return response.writeHead(405, { Allow: 'GET, HEAD' }).end()
    const url = new URL(request.url ?? '/', base)
    const match = /^\/v1\/export\/([a-f\d-]{36})\/(.+)$/u.exec(url.pathname)
    if (!match) return response.writeHead(404).end()
    const relative = decodeURIComponent(match[2]!)
    const bundle = bundles.get(match[1]!)
    const original = bundle?.files.get(relative)
    if (!bundle || !original) return response.writeHead(404).end()
    const target = join(bundle.directory, relative)
    if (await realpath(target) !== target) return response.writeHead(404).end()

    // The allowlist comes from the staging bundle. Check the opened file so a
    // replaced output directory or a new symlink cannot expose another file.
    const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
    try {
      if (!sameFile(await handle.stat({ bigint: true }), original)) return response.writeHead(404).end()
      const bytes = request.method === 'HEAD' ? undefined : await handle.readFile()
      if (bytes && !sameFile(await handle.stat({ bigint: true }), original)) return response.writeHead(404).end()
      return response.writeHead(200, {
        'Content-Type': exportContentType(relative), 'Content-Length': String(original.size),
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      }).end(bytes)
    } finally {
      await handle.close()
    }
  }

  function listen() {
    return new Promise<URL>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, host, () => {
        server.off('error', reject)
        server.unref()
        const address = server.address()
        if (address && typeof address !== 'string') resolve(new URL(`http://${host}:${address.port}`))
        else reject(new Error('Could not determine the PenX component preview address.'))
      })
    }).catch(error => { started = undefined; throw error })
  }

  const prepare: PrepareComponentPreview = async (folder, page) => {
    const files = await bundleFiles(folder)
    if (closed) throw new Error('The PenX component preview server is closed.')
    const base = await (started ??= listen())
    return directory => {
      const token = randomUUID()
      if (!closed) bundles.set(token, { directory, files })
      return new URL(`/v1/export/${token}/${encodeURIComponent(page)}`, base).href
    }
  }

  return {
    prepare,
    async close() {
      closed = true
      bundles.clear()
      if (!await started?.catch(() => undefined)) return
      const stopped = new Promise<void>(resolve => server.close(() => resolve()))
      server.closeAllConnections()
      await stopped
    },
  }
}
