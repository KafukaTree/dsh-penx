// Import in the app's Node development host. The two callbacks run in that host
// and take no request arguments. A renderer can keep Node integration disabled.
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { basename, dirname, isAbsolute, join } from 'node:path'

const format = 'penx-page-source-v1'
const maxCapture = 64 * 1024 * 1024
const maxStates = 128
const timeout = 60_000
const stateName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u
const validState = name => typeof name === 'string' && stateName.test(name)
const unavailable = 'Page source unavailable. Check that the development app is running and use its current source file.'
const errors = new Map([
  ['busy', 'Page source is busy with another capture.'],
  ['unknown', 'Unknown page state. Use describePageSource to list the declared names.'],
  ['callback', 'The development app could not prepare or capture the page state.'],
  ['limit', 'Page capture exceeds the 64 MiB limit.'],
  ['invalid', 'Invalid page source request.'],
])

function sourcePath(file) {
  if (typeof process.getuid !== 'function') throw new Error('Page sources require POSIX Unix sockets and file permissions.')
  if (typeof file !== 'string' || !isAbsolute(file) || !file.endsWith('.penx-source.json') || file.includes('\0')) {
    throw new Error('Use an absolute path ending in .penx-source.json.')
  }
  return join(realpathSync(dirname(file)), basename(file))
}

// A descriptor cannot supply addresses. Even a copy at a different path derives
// a different socket address. /tmp keeps the pathname below Darwin's UDS limit.
function socketDirectory(file, key) {
  const id = createHash('sha256').update(`${process.getuid()}\0${file}\0${key}`).digest('hex').slice(0, 40)
  return join('/tmp', `penx-source-${id}`)
}

function privateToOwner(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0
}

function readSource(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || !privateToOwner(stat) || stat.size > 1024) throw new Error()
    const bytes = Buffer.alloc(1025)
    const size = readSync(fd, bytes, 0, bytes.length, 0)
    if (!size || size !== stat.size) throw new Error()
    const data = JSON.parse(bytes.toString('utf8', 0, size))
    if (data?.format !== format || typeof data.key !== 'string' || !/^[a-f0-9]{64}$/u.test(data.key) || Object.keys(data).length !== 2) throw new Error()
    const dir = socketDirectory(file, data.key)
    const dirStat = lstatSync(dir)
    const path = join(dir, 'source.sock')
    const socketStat = lstatSync(path)
    if (!dirStat.isDirectory() || !privateToOwner(dirStat) || !socketStat.isSocket() || !privateToOwner(socketStat)) throw new Error()
    return { path, key: data.key }
  } finally {
    closeSync(fd)
  }
}

// One half-closed request per connection. Bound the raw bytes before decoding JSON.
async function readMessage(socket, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw new Error('Page source message exceeds the size limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function sameEntry(path, identity) {
  if (!identity) return false
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return current?.dev === identity.dev && current.ino === identity.ino
}

/** Publish a development app. `states` is a record of names to async UI setters. */
export async function startPageSource({ sourceFile, capture, states = {} }) {
  const file = sourcePath(sourceFile)
  if (typeof capture !== 'function') throw new TypeError('Provide a capture callback.')
  if (!states || ![null, Object.prototype].includes(Object.getPrototypeOf(states))) throw new TypeError('Provide a record of named state callbacks.')
  const setters = new Map(Object.entries(states))
  if (setters.size > maxStates) throw new Error('Too many named page states (maximum 128).')
  for (const [name, set] of setters) {
    if (!validState(name) || typeof set !== 'function') throw new TypeError('Provide a callback for each safe page state name.')
  }

  const key = randomBytes(32).toString('hex')
  const dir = socketDirectory(file, key)
  const binding = join(dir, 'binding.sock')
  const path = join(dir, 'source.sock')
  const clients = new Set()
  let busy = false, closing, descriptor, fileId, socketId

  async function serve(socket) {
    const fail = code => socket.end(`!${code}`)
    let input
    try { input = JSON.parse((await readMessage(socket, 1024)).toString('utf8')) }
    catch { if (!socket.destroyed) fail('invalid'); return }
    if (socket.destroyed || closing) return
    if (!Array.isArray(input) || input[0] !== key || input.length < 2 || input.length > 3) return fail('invalid')
    const [, action, state] = input
    if (action === 'describe' && input.length === 2) return socket.end(`=${JSON.stringify({ states: [...setters.keys()] })}`)
    if (action !== 'capture' || (input.length === 3 && !validState(state))) return fail('invalid')
    if (state !== undefined && !setters.has(state)) return fail('unknown')
    if (busy) return fail('busy')
    busy = true
    try {
      if (state !== undefined) await setters.get(state)()
      if (socket.destroyed || closing) return
      const value = await capture()
      if (socket.destroyed || closing) return
      if (value?.format !== 'penx-page-capture' || value.version !== 1) return fail('callback')
      const json = JSON.stringify(value)
      if (Buffer.byteLength(json) > maxCapture) return fail('limit')
      socket.write('=')
      socket.end(json)
    } catch {
      if (!socket.destroyed) fail('callback')
    } finally {
      // A disconnect or timeout cannot cancel a setter owned by the app. Keep
      // the lock until the outstanding callback settles, even if its peer left.
      busy = false
    }
  }

  const server = createServer({ allowHalfOpen: true }, socket => {
    clients.add(socket)
    const deadline = setTimeout(() => socket.destroy(), timeout)
    socket.once('close', () => { clearTimeout(deadline); clients.delete(socket) })
    socket.on('error', () => socket.destroy())
    serve(socket).catch(() => socket.destroy())
  })
  server.maxConnections = 4
  mkdirSync(dir, { mode: 0o700 })
  const dirId = lstatSync(dir, { bigint: true })

  async function cleanup() {
    for (const socket of clients) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    try {
      if (sameEntry(file, fileId)) unlinkSync(file)
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
      if (sameEntry(dir, dirId)) {
        if (sameEntry(path, socketId)) unlinkSync(path)
        try { rmdirSync(dir) } catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error }
      }
    }
  }
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(binding, resolve)
    })
    chmodSync(binding, 0o600)
    socketId = lstatSync(binding, { bigint: true })
    // libuv unlinks its bind pathname on close. Publish under a separate name
    // so cleanup can check ownership before unlinking the advertised socket.
    renameSync(binding, path)
    descriptor = openSync(file, 'wx', 0o600)
    fileId = fstatSync(descriptor, { bigint: true })
    writeFileSync(descriptor, JSON.stringify({ format, key }))
    return { close: () => closing ??= cleanup() }
  } catch (error) {
    await cleanup()
    if (error.code === 'EEXIST') throw new Error('Page source file already exists. Choose an unused source file path.')
    throw error
  }
}

async function request(sourceFile, action, state) {
  const file = sourcePath(sourceFile)
  let source
  try { source = readSource(file) } catch { throw new Error(unavailable) }
  const socket = createConnection({ path: source.path })
  const deadline = setTimeout(() => socket.destroy(new Error('Page source request timed out.')), timeout)
  let bytes
  try {
    socket.end(JSON.stringify(state === undefined ? [source.key, action] : [source.key, action, state]))
    bytes = await readMessage(socket, action === 'describe' ? 16 * 1024 : maxCapture + 1)
  } catch (error) {
    if (error.code) throw new Error(unavailable)
    throw error
  } finally {
    clearTimeout(deadline)
    socket.destroy()
  }
  if (bytes[0] === 0x21) throw new Error(errors.get(bytes.toString('utf8', 1, 32)) ?? unavailable)
  if (bytes[0] !== 0x3d) throw new Error(unavailable)
  return JSON.parse(bytes.toString('utf8', 1))
}

/** Return only the app's public catalog, without reading or changing the UI. */
export async function describePageSource(sourceFile) {
  const { states } = await request(sourceFile, 'describe')
  if (!Array.isArray(states) || states.length > maxStates || !states.every(validState)) throw new Error('Invalid page state catalog.')
  return { states }
}

/** Omit `state` for the current UI or supply a registered name. */
export async function requestPageState(sourceFile, state) {
  if (state !== undefined && !validState(state)) throw new TypeError('Invalid page state name.')
  const envelope = await request(sourceFile, 'capture', state)
  if (envelope?.format !== 'penx-page-capture' || envelope.version !== 1) throw new Error('Invalid page capture envelope.')
  return envelope
}
