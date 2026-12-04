import { link, mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { commitDesign, readDesign, RevisionConflict, type DesignRecord } from '../design-storage'
import { historyInfo, isObject, openSavedFile, parseExactDocument, pythonTruthy, verifyHistoryDirectory, type JsonObject } from '../mcp-document'
import { windowsAssetPath } from '../windows'
import { editorMatches, propertyUpdates } from '../design/index'
import { SVG_PREVIEW_INPUT_LIMIT, svgPreview } from './svg-preview'
import {
  blankDraft, BridgeError, CANVAS_BODY_LIMIT, canonicalPath, capability, DOC_VERSION, errorCode, exists, historyFolder, identifier,
  label, liveActor, PANEL_LEASE_MS, REVISION, revisionOf, serialQueue, validViewField,
} from './shared'

const assets = new Set(['.png', '.jpeg', '.jpg', '.webp', '.gif', '.svg', '.avif', '.woff', '.woff2', '.ttf', '.otf'])
const exports = new Set(['.pdf', '.html', '.zip'])
const programs = new Map([['shaders', new Set(['.glsl', '.frag', '.fs', '.vert'])], ['scripts', new Set(['.js'])]])
const viewFields = ['viewId', 'uiBuild'] as const
const isoTime = (ns: bigint) => new Date(Number(ns / 1_000_000n)).toISOString().replace('Z', '+00:00')

function nativeDocument(raw: Buffer) {
  const doc = parseExactDocument(raw)
  if (doc.hasDuplicateKeys) throw new BridgeError(422, '画板含有重复字段，请先在源文件中纠正重复字段，再打开原生画布。')
  if (doc.hasPreciseNumbers) throw new BridgeError(422, '画板含有超出原生编辑器数字精度的值。请用 PenX 的 apply_batch 编辑，以保留原始精度。')
  return doc.data
}

function checkSaveSize(client: string, fileURI: string, content: string) {
  const save = { action: 'save', client, fileURI, content }
  if (Buffer.byteLength(content) > CANVAS_BODY_LIMIT || Buffer.byteLength(JSON.stringify(save)) > CANVAS_BODY_LIMIT) {
    throw new BridgeError(413, '这份画板的保存请求超过 32 MiB。请拆分画板后再打开编辑。')
  }
}

const reconnected = () => new BridgeError(409, 'This canvas has reconnected in another view.', 'canvas_session_changed')

export interface CanvasStatus extends JsonObject {
  url: string | null
  file: string
  canvasId: string
  view: 'browser' | 'panel'
  ready: boolean
  selection: unknown[]
  revision: string | null
  mode: 'live' | 'connecting' | 'disconnected' | 'history'
}

interface Command {
  id: string
  name: string
  arguments: JsonObject
  actor: JsonObject
  description: string
}

export interface RefreshMetadata {
  savedRevision?: unknown
  targetId?: unknown
  targetName?: unknown
  targetCount?: unknown
  actor?: unknown
}

interface CommandReply { value: unknown; revision: string | null }
interface PendingCommand {
  resolve: (reply: CommandReply) => void
  reject: (error: Error) => void
}

export class LiveCanvas {
  readonly token = capability()
  readonly fileURI: string
  publicUrl: string | null = null
  private panel = false
  private reservationUntil = 0
  private id = identifier()
  private client: string | null = null
  private lastPoll = 0
  private closed = false
  private openData: JsonObject | null = null
  private previewData: JsonObject | null = null
  private readonly imageSvgs = new WeakMap<JsonObject, Set<string>>()
  private revision: string | null = null
  private loadedDraft = false
  private previewRevision: string | null = null
  private viewInfo: JsonObject = {}
  private selection: unknown[] = []
  private createdAt = Date.now()
  private commands: (Command | null)[] = []
  private refresh: RefreshMetadata | null = null
  private pending = new Map<string, PendingCommand>()
  private inFlight: string | null = null
  private waiters = new Set<() => void>()
  private patch: { token: string; document: DesignRecord; matched: boolean } | null = null
  private readonly serial = serialQueue()

  constructor(readonly file: string, public draft = false) {
    this.fileURI = pathToFileURL(file).href
  }

  private connected() {
    return this.client !== null && !this.previewRevision && this.lastPoll > 0
      && (performance.now() - this.lastPoll < 12_000 || (this.inFlight !== null && this.pending.has(this.inFlight)))
  }

  setPanel(panel: boolean) {
    this.panel = panel
    this.reservationUntil = panel ? performance.now() + PANEL_LEASE_MS : 0
  }

  holdsPanel() { return this.panel && (performance.now() < this.reservationUntil || this.connected()) }

  matchesId(canvasId: string) { return canvasId === this.id }

  status(): CanvasStatus {
    const ready = this.connected()
    const reserved = this.panel && performance.now() < this.reservationUntil
    const previewRevision = this.panel && !reserved ? null : this.previewRevision
    const mode = previewRevision ? 'history' : ready ? 'live' : reserved ? 'connecting' : 'disconnected'
    return {
      url: this.publicUrl, file: this.file, canvasId: this.id, view: this.panel ? 'panel' : 'browser',
      ready, selection: this.selection, revision: previewRevision ?? this.revision, mode, ...this.viewInfo,
      ...(previewRevision && { previewRevision, readOnly: true, snapshotFile: join(historyFolder(this.file), previewRevision + '.pen') }),
      ...(reserved && !ready && { panelReserved: true }),
      ...(this.draft && !exists(this.file) && { unsavedDraft: true }),
    }
  }

  async call(name: string, args: JsonObject, canvasId: string, actor?: unknown): Promise<CommandReply> {
    if (canvasId !== this.id) throw new Error('This PenX view reconnected. Read its current state before editing.')
    if (!this.connected()) throw new Error('This PenX canvas is disconnected. Check its live state before retrying.')
    const id = identifier()
    let timeout: NodeJS.Timeout | undefined
    try {
      return await new Promise<CommandReply>((resolve, reject) => {
        this.pending.set(id, { resolve, reject })
        this.commands.push({ id, name, arguments: args, actor: liveActor(actor), description: label(args.description, 140) })
        this.wake()
        timeout = setTimeout(() => reject(new Error('The editor did not confirm the operation. Read the canvas before retrying.')), 35_000)
      })
    } finally {
      clearTimeout(timeout)
      this.pending.delete(id)
      if (this.inFlight === id) this.inFlight = null
    }
  }

  private wake() {
    for (const ready of this.waiters) ready()
  }

  private async next(client: unknown) {
    const generation = this.id
    this.checkClient(client)
    if (this.previewRevision) throw new Error('Return to the current document before editing.')
    this.setPanel(this.panel)
    this.lastPoll = performance.now()
    const deadline = this.lastPoll + 2_000
    while (performance.now() < deadline) {
      this.checkClient(client)
      if (generation !== this.id) throw reconnected()
      if (this.commands.length === 0) {
        await new Promise<void>(resolve => {
          const complete = () => {
            clearTimeout(timer)
            this.waiters.delete(complete)
            resolve()
          }
          const timer = setTimeout(complete, Math.max(0, deadline - performance.now()))
          this.waiters.add(complete)
        })
        continue
      }
      const command = this.commands.shift()
      if (command) {
        if (!this.pending.has(command.id)) continue
        this.inFlight = command.id
        return command
      }
      const metadata = this.refresh
      this.refresh = null
      const raw = await readFile(this.file).catch(() => null)
      this.checkClient(client)
      if (generation !== this.id) throw reconnected()
      if (!raw) continue
      const revision = revisionOf(raw)
      if (revision === this.revision) continue
      const { actor = null, ...details } = metadata?.savedRevision === revision ? metadata : {}
      return { id: null, name: 'save', arguments: { refreshFromDisk: true, savedRevision: revision, ...details }, actor }
    }
    return null
  }

  async queueRefresh(canvasId: string, { savedRevision, targetId, targetName, targetCount, actor }: RefreshMetadata): Promise<boolean> {
    if (canvasId !== this.id || !this.connected()) return false
    const metadata: RefreshMetadata = {}
    if (savedRevision !== undefined && savedRevision !== null) {
      if (typeof savedRevision !== 'string' || !REVISION.test(savedRevision) || savedRevision === this.revision) return false
      const raw = await readFile(this.file).catch(() => null)
      if (!raw || revisionOf(raw) !== savedRevision || canvasId !== this.id || !this.connected() || savedRevision === this.revision) return false
      metadata.savedRevision = savedRevision
      if (isObject(actor) && label(actor.name, 48)) metadata.actor = liveActor(actor)
      if (typeof targetCount === 'number' && Number.isInteger(targetCount) && targetCount > 0) metadata.targetCount = targetCount
      if (targetCount == null || metadata.targetCount === 1) {
        if (typeof targetId === 'string' && targetId.length > 0 && targetId.length <= 256) metadata.targetId = targetId
        const name = label(targetName, 140)
        if (name) metadata.targetName = name
      }
    }
    if (!this.refresh) {
      this.refresh = metadata
      this.commands.push(null)
      this.wake()
    } else if (Object.keys(metadata).length > 1 || (metadata.savedRevision && metadata.savedRevision !== this.refresh.savedRevision)) {
      this.refresh = metadata
    }
    return true
  }

  private asset(raw: unknown, forExport = false): string {
    const invalid = () => new Error('Use a supported asset or export path in the design folder.')
    if (typeof raw !== 'string' || raw.includes('\0')) throw invalid()
    let candidate: string | null
    try {
      if (process.platform === 'win32') candidate = windowsAssetPath(raw)
      else {
        const path = /^file:/i.test(raw) ? fileURLToPath(raw) : raw
        candidate = '/' + path.replace(/^\/+/, '')
      }
    } catch { throw invalid() }
    if (!candidate) throw invalid()
    const file = canonicalPath(candidate)
    const local = relative(dirname(this.file), file)
    if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) throw invalid()
    const parts = local.split(sep)
    const suffix = extname(file).toLowerCase()
    if (!assets.has(suffix) && !(forExport && exports.has(suffix)) && !(parts.length >= 2 && programs.get(parts[0]!)?.has(suffix))) throw invalid()
    return file
  }

  private documentImageSvgs(document: JsonObject) {
    const existing = this.imageSvgs.get(document)
    if (existing) return existing
    const files = new Set<string>()
    const todo: unknown[] = [document]
    const variables = isObject(document.variables) ? document.variables : {}
    const references: unknown[] = []
    while (todo.length) {
      const item = todo.pop()
      if (Array.isArray(item)) {
        for (const value of item) todo.push(value)
      } else if (isObject(item)) {
        if (item.type === 'image') references.push(item.url)
        for (const value of Object.values(item)) if (value && typeof value === 'object') todo.push(value)
      }
    }
    const visited = new Set<string>()
    while (references.length) {
      const url = references.pop()
      if (typeof url !== 'string' || visited.has(url)) continue
      visited.add(url)
      if (url.startsWith('$')) {
        const name = url.slice(1)
        const variable = Object.hasOwn(variables, name) ? variables[name] : undefined
        if (isObject(variable)) {
          if (Array.isArray(variable.value)) {
            for (const entry of variable.value) if (isObject(entry)) references.push(entry.value)
          } else references.push(variable.value)
        }
        continue
      }
      try {
        const uri = isAbsolute(url) ? pathToFileURL(url) : new URL(url, this.fileURI)
        if (uri.protocol === 'file:' && decodeURIComponent(uri.pathname).toLowerCase().endsWith('.svg')) files.add(this.asset(uri.href))
      } catch { /* The renderer handles inaccessible image references. */ }
    }
    this.imageSvgs.set(document, files)
    return files
  }

  private readAsset(message: JsonObject) {
    return this.serial(async () => {
      this.checkClient(message.client)
      this.setPanel(this.panel)
      const path = this.asset(message.path)
      const info = await stat(path).catch(error => {
        if (errorCode(error) === 'ENOENT') return null
        throw error
      })
      if (!info?.isFile()) return null
      const preview = message.imagePreview === true && extname(path).toLowerCase() === '.svg' && info.size <= SVG_PREVIEW_INPUT_LIMIT
        && [this.previewData ?? this.openData, this.patch?.document.data].some(document => document && this.documentImageSvgs(document).has(path))
      return { source: await readFile(path), preview }
    }).then(async asset => {
      if (!asset) return null
      const png = asset.preview ? await svgPreview(asset.source) : undefined
      return (png ?? asset.source).toString('base64')
    })
  }

  private async writeAsset(path: unknown, encoded: unknown) {
    const file = this.asset(path, true)
    if (typeof encoded !== 'string' || !/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/.test(encoded)) {
      throw new Error('Asset data must be valid base64.')
    }
    const data = Buffer.from(encoded, 'base64')
    await mkdir(dirname(file), { recursive: true })
    // Stage before linking so the existing export is never opened for writing.
    const stage = join(dirname(file), `.penx-asset-${identifier()}`)
    const output = await open(stage, 'wx', 0o600)
    try {
      try { await output.writeFile(data) }
      finally { await output.close() }
      try { await link(stage, file) }
      catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
        if (!(await readFile(file)).equals(data)) throw new Error(`Choose a new export name. This file already exists: ${basename(file)}`)
      }
    } finally { await unlink(stage) }
  }

  private checkClient(client: unknown) {
    if (this.client === null || client !== this.client) throw reconnected()
  }

  matchesClient(client: unknown): boolean { return client === this.client }

  async close(reason: string, client?: unknown): Promise<boolean> {
    return this.serial(() => {
      if (client !== undefined && client !== this.client) return false
      this.closed = true
      this.detach(reason)
      return true
    })
  }

  async detachClient(reason: string, client?: unknown): Promise<boolean> {
    return this.serial(() => {
      if (client !== undefined && this.client !== null && client !== this.client) return false
      this.detach(reason)
      return true
    })
  }

  private detach(reason: string) {
    for (const command of this.pending.values()) command.reject(new Error(reason))
    this.pending.clear()
    this.commands = []
    this.refresh = null
    this.client = null
    this.revision = null
    this.openData = null
    this.previewData = null
    this.loadedDraft = false
    this.patch = null
    this.lastPoll = 0
    this.inFlight = null
    this.selection = []
    this.viewInfo = {}
    this.previewRevision = null
    this.wake()
  }

  private async current() {
    try {
      const doc = await readDesign(this.file)
      this.draft = false
      return doc
    } catch (error) {
      if (!this.draft || errorCode(error) !== 'ENOENT') throw error
      return { ...blankDraft(), modifiedNs: BigInt(this.createdAt) * 1_000_000n }
    }
  }

  private async snapshot(revision: unknown) {
    if (typeof revision !== 'string' || !REVISION.test(revision)) throw new Error('Choose a valid saved revision.')
    const file = join(historyFolder(this.file), revision + '.pen')
    if (process.platform === 'win32') await verifyHistoryDirectory(dirname(file), true)
    const source = await openSavedFile(file, true)
    const raw = await source.readFile().finally(() => source.close())
    if (revisionOf(raw) !== revision) throw new Error('The saved snapshot no longer matches its revision.')
    return raw
  }

  private async history() {
    try {
      const info = await historyInfo(this.file)
      this.draft = false
      return { ...info, openRevision: this.revision }
    } catch (error) {
      if (!this.draft || errorCode(error) !== 'ENOENT') throw error
      return { name: '未命名', openRevision: this.revision, unsavedDraft: true, tracked: false,
        current: { revision: blankDraft().revision, savedAt: isoTime(BigInt(this.createdAt) * 1_000_000n) }, versions: [] }
    }
  }

  private async load(message: JsonObject) {
    if (this.closed) throw new BridgeError(409, 'This PenX canvas session is unavailable.', 'canvas_session_changed')
    if (typeof message.client !== 'string' || !message.client) throw new Error('A live canvas requires a client identifier.')
    const doc = await this.current()
    const content = JSON.stringify(doc.data)
    const snapshot = message.previewRevision != null ? await this.snapshot(message.previewRevision) : null
    if (!snapshot) {
      checkSaveSize(message.client, this.fileURI, content)
      if ('raw' in doc) nativeDocument(doc.raw)
    }
    this.detach('The canvas reloaded. Read its current state before retrying.')
    this.client = message.client
    this.id = identifier()
    this.revision = doc.revision
    this.loadedDraft = this.draft
    this.previewRevision = typeof message.previewRevision === 'string' ? message.previewRevision : null
    this.openData = this.previewRevision ? null : doc.data
    this.previewData = snapshot ? parseExactDocument(snapshot).data : null
    return { filePath: this.file, content, updatedAt: Math.round(Number(doc.modifiedNs) / 1e6),
      fileURI: this.fileURI, canvasId: this.id, revision: doc.revision, unsavedDraft: this.draft }
  }

  private updateView(message: JsonObject) {
    for (const field of viewFields) if (validViewField(message[field])) this.viewInfo[field] = message[field]
    if (typeof message.active === 'boolean') this.viewInfo.active = message.active
  }

  private async save(message: JsonObject) {
    if (this.previewRevision) return 4
    if (message.fileURI !== this.fileURI) throw new Error('The editor save does not match this canvas file.')
    if (typeof message.content !== 'string') throw new Error('A .pen document must be a JSON object.')
    const data = nativeDocument(Buffer.from(message.content))
    if (this.patch) {
      const raw = await readFile(this.file)
      this.patch.matched = revisionOf(raw) === this.patch.document.revision && editorMatches(this.patch.document.data, data)
      return this.patch.matched ? 0 : 7
    }
    if (this.loadedDraft && !['children', 'variables', 'themes', 'imports'].some(key => pythonTruthy(data[key]))) {
      return exists(this.file) ? 7 : 0
    }
    try {
      const content = Object.hasOwn(data, 'version') ? data : { ...data, version: DOC_VERSION }
      const { revision } = await commitDesign(this.file, content, this.loadedDraft
        ? { createOnly: true, indent: 2 } : { expectedRevision: this.revision!, indent: 2 })
      this.loadedDraft = false
      this.draft = false
      this.revision = revision
      this.openData = content
      return 0
    } catch (error) {
      if (error instanceof RevisionConflict || errorCode(error) === 'EEXIST' || (error instanceof Error && error.message.startsWith('design already exists:'))) return 7
      throw error
    }
  }

  receive(message: JsonObject): Promise<unknown> {
    if (message.action === 'next') return this.next(message.client)
    if (message.action === 'read-asset') return this.readAsset(message)
    return this.serial(async () => {
      if (message.action === 'load') return this.load(message)
      this.checkClient(message.client)
      this.setPanel(this.panel)
      switch (message.action) {
        case 'history': return this.history()
        case 'history-snapshot': return (await this.snapshot(message.revision)).toString('base64')
        case 'disconnect':
          this.detach('The canvas closed. Check its live state before retrying.')
          this.reservationUntil = this.panel && message.keepPanel === true ? performance.now() + PANEL_LEASE_MS : 0
          return null
        case 'history-preview':
          if (typeof message.revision === 'string' && REVISION.test(message.revision)) {
            this.previewRevision = message.revision
            this.openData = null
            this.patch = null
          }
          this.updateView(message)
          return null
        case 'begin-patch': {
          if (this.previewRevision || !this.openData) return null
          const document = await readDesign(this.file)
          if (document.revision !== message.savedRevision || document.revision === this.revision) return null
          // A native property patch uses the same Number and save transport as a full reload.
          checkSaveSize(this.client!, this.fileURI, JSON.stringify(document.data))
          nativeDocument(document.raw)
          const updates = propertyUpdates(this.openData, document.data)
          if (updates === null) return null
          const token = identifier()
          this.patch = { token, document, matched: updates.length === 0 }
          this.lastPoll = performance.now()
          return { token, updates }
        }
        case 'finish-patch': {
          const patch = this.patch
          if (!patch || patch.token !== message.patchToken) return null
          this.patch = null
          this.lastPoll = performance.now()
          if (message.completed !== true || !patch.matched || patch.document.revision !== revisionOf(await readFile(this.file))) return null
          this.revision = patch.document.revision
          this.openData = patch.document.data
          return this.revision
        }
        case 'save': return this.save(message)
        case 'ready':
          if (this.previewRevision) throw new Error('Return to the current document before editing.')
          this.updateView(message)
          this.lastPoll = performance.now()
          return null
        case 'focus':
          if (typeof message.active !== 'boolean') throw new Error('A canvas focus update requires a boolean.')
          this.viewInfo.active = message.active
          return null
        case 'selection':
          if (!Array.isArray(message.nodes)) throw new Error('A selection update requires a node list.')
          this.selection = message.nodes
          return null
        case 'result': {
          const id = message.id
          if (typeof id !== 'string') throw new Error('An editor reply requires a command identifier.')
          const pending = this.pending.get(id)
          if (typeof message.transportError === 'string') pending?.reject(new Error(message.transportError))
          else pending?.resolve({ value: message.result, revision: this.revision })
          if (this.inFlight === id) this.inFlight = null
          this.lastPoll = performance.now()
          return null
        }
        case 'has-asset': {
          const path = this.asset(message.path)
          return stat(path).then(info => info.isFile(), error => {
            if (errorCode(error) === 'ENOENT') return false
            throw error
          })
        }
        case 'write-asset':
          if (this.previewRevision) throw new Error('历史版本仅供预览。')
          await this.writeAsset(message.path, message.data)
          return null
        default: throw new Error('Unknown canvas request.')
      }
    })
  }
}
