import { randomUUID } from 'node:crypto'
import { RevisionConflict, commitDesign, readDesign, withStorageLock } from '../design-storage'
import { isObject, type JsonObject } from '../mcp-document'
import mcpContract from '../mcp-tools.json'
import { designSystem, designSystems, pencilThemeLibraryPath, readTemplate, styleContext, styleDraft, stylePreview, styles, systemThumbnail } from './catalog'
import { basename, dirname, join } from 'node:path'
import { cachedThumbnail, cachedThumbnails } from '../render/thumbnail'
import { BridgeError, booleanArgument, errorMessage, exists, listArgument, MAX_OPEN_FILES, penPath, stringArgument, validViewField, workspaceState } from './shared'
import { exportSummary } from './export-summary'
import { registerExport } from './export-preview'
import { componentExportLabel } from './paths'
import { BridgeState, CanvasSession } from './state'
import { WebImport } from './web-import'
import {
  deleteBoard, duplicateBoard, existingDirectory, filesRequested, folderName, homeDocuments, managedBoard, nextDraftPath,
  openCapacity, recentIndex, removeRecent, renameBoard, revealDirectory, revealFile, selectNativeDirectory, selectNativeFiles, thumbnailPaths, unavailable,
} from './workspace'

interface Picker {
  controller: AbortController
  outcome: { state: 'selected'; files: string[] } | { state: 'error'; message: string } | { state: 'cancelled' } | null
}

type Handler = (args: JsonObject, sidebar?: string) => unknown

const boardHints = new Map([
  ['rename_board', '从家园重新选择画板，关闭已打开的标签，并使用一个未占用的 .pen 文件名。'],
  ['duplicate_board', '从家园重新选择画板，使用未占用的 .pen 文件名并检查目录写权限。'],
  ['delete_board', '从家园重新选择画板，关闭已打开的标签，并检查工作区废纸篓的写权限。'],
  ['reveal_board', '刷新家园列表并确认文件仍在磁盘上。'],
])

function exportFailure(error: unknown) {
  if (error instanceof BridgeError) return error
  const message = errorMessage(error)
  if (error instanceof RevisionConflict) return new BridgeError(409, '画板在导出期间被改动，请重新选择图层再导出。')
  if (message.startsWith('The output directory already exists')) return new BridgeError(400, '输出位置里已经有同名文件夹，请换一个位置或名字。')
  if (message.startsWith('Choose an unused output directory outside the board history')) return new BridgeError(400, '不能导出到画板的版本历史目录里。')
  if (message.startsWith('A local design dependency changed during export')) return new BridgeError(409, '导出期间有本地素材被改动，请重试。')
  if (message.startsWith('The output directory parent changed during export')) return new BridgeError(409, '输出位置在导出期间被改动，请重试。')
  if (message.includes('output_directory must be')) return new BridgeError(400, '输出位置必须是一个还不存在的绝对路径。')
  return new BridgeError(500, `导出失败：${message}`)
}

export class HostTools {
  private readonly pickers = new Map<string, Picker>()
  private readonly tools: Map<string, Handler>
  private readonly webImport: WebImport

  constructor(private readonly bridge: BridgeState) {
    this.webImport = new WebImport(bridge)
    const { root, registry, serial } = bridge
    const openFiles = () => bridge.openFiles()
    const thumbnailDirectory = () => join(workspaceState(), 'thumbs')
    this.tools = new Map<string, Handler>([
      ['list_penx_mcp_tools', () => ({
        tools: mcpContract.tools.map(({ name, description, inputSchema, outputSchema }) =>
          ({ name, description, inputSchema, ...(outputSchema && { outputSchema }) })),
      })],
      ['list_live_canvas_home', async () => {
        const home = await homeDocuments()
        if (!home.libraries.length) return home
        const source = await pencilThemeLibraryPath(root)
        return { ...home, libraries: home.libraries.filter(entry => entry.file !== source) }
      }],
      ['live_canvas_web_import_status', (_args, sidebar) => this.webImport.status(sidebar)],
      ['cancel_live_canvas_web_import', (_args, sidebar) => this.webImport.cancelFromPanel(sidebar)],
      ['import_live_canvas_webpage', async (args, sidebar) => {
        const result = await this.webImport.run(args, sidebar)
        if (result.status === 'blocked') return result
        const { session, ...report } = result
        return { ...this.binding(session), ...report }
      }],
      ['list_live_canvas_design_systems', async () => ({ systems: (await designSystems(root)).map(({ source: _source, ...entry }) => entry) })],
      ['live_canvas_design_system_thumbnail', args => systemThumbnail(root, stringArgument(args, 'system_id'))],
      ['list_live_canvas_styles', () => ({ styles: [...styles(root).values()].map(({ id, name, style, params, previews, palette, featuredRank, useCase, draftTemplate }) => {
        const platforms = Object.keys(previews)
        const previewUrls = Object.fromEntries(platforms.map(platform => [platform, `/v1/style-preview/${encodeURIComponent(id)}/${platform}`]))
        return { id, name, group: style, params, platforms, ...(platforms.length && { previewUrls }), ...(palette && { palette }),
          ...(featuredRank !== undefined && { featuredRank }), ...(useCase && { useCase }),
          ...(draftTemplate && { draftPlatforms: Object.keys(draftTemplate.frames) }) }
      }) })],
      ['live_canvas_style_context', args => styleContext(root, stringArgument(args, 'style_id'))],
      ['live_canvas_style_preview', args => stylePreview(root, stringArgument(args, 'style_id'), stringArgument(args, 'platform'))],
      ['live_canvas_thumbnail', async args => {
        const [entry] = await thumbnailPaths([this.thumbnailEntry(args)])
        const result = await cachedThumbnail(root, entry!, thumbnailDirectory())
        return result.state === 'ready' ? { state: 'ready', version: result.version, image: result.image } : unavailable()
      }],
      ['live_canvas_thumbnails', args => this.thumbnails(args)],
      ['create_live_canvas_draft', (args, sidebar) => serial(async () => {
        const files = listArgument(args, 'open_files', true)
        openCapacity(files)
        if (Object.hasOwn(args, 'style_id')) {
          const style = styleContext(root, stringArgument(args, 'style_id'))
          return this.openSavedDraft(style.name, await styleDraft(root, style, args.style_platform), files, sidebar)
        }
        return withStorageLock(async () => {
          const taken = await openFiles()
          for (const file of files) taken.add(file)
          const file = await nextDraftPath(undefined, undefined, taken)
          return this.binding(await bridge.open(file, sidebar, true))
        })
      })],
      ['open_live_canvas_design_system', (args, sidebar) => serial(async () => {
        openCapacity(listArgument(args, 'open_files', true))
        const system = await designSystem(root, stringArgument(args, 'system_id'))
        return this.openSavedDraft(system.name, await readTemplate(system.source), [], sidebar)
      })],
      ['choose_live_canvas_file', (args, sidebar) => serial(async () => this.binding(await bridge.open(penPath(args.file_path), sidebar)))],
      ['choose_live_canvas_files', (args, sidebar) => serial(async () => {
        const files = filesRequested(listArgument(args, 'file_paths'))
        const opened = listArgument(args, 'open_files', true).map(penPath)
        const fresh = files.filter(file => !opened.includes(file))
        openCapacity(opened, fresh.length)
        for (const file of fresh) {
          await readDesign(file).catch(error => { throw new BridgeError(400, `无法打开 ${basename(file)}：${errorMessage(error)}`) })
        }
        const bindings = []
        for (const file of fresh) bindings.push(this.binding(await bridge.open(file, sidebar)))
        return { files, bindings }
      })],
      ['remove_live_canvas_recent', args => removeRecent(penPath(args.file_path))],
      ['rename_live_canvas_file', args => serial(async () => {
        try { return await renameBoard(penPath(args.file_path), stringArgument(args, 'name'), false, openFiles) }
        catch (error) { throw new BridgeError(400, errorMessage(error)) }
      })],
      ['reveal_live_canvas_file', async args => { await revealFile(penPath(args.file_path)); return { ok: true } }],
      ['rename_board', args => serial(() => renameBoard(stringArgument(args, 'file_path'), stringArgument(args, 'name'), true, openFiles))],
      ['duplicate_board', args => duplicateBoard(stringArgument(args, 'file_path'), Object.hasOwn(args, 'name') ? stringArgument(args, 'name') : undefined)],
      ['delete_board', args => serial(() => deleteBoard(stringArgument(args, 'file_path'), openFiles))],
      ['reveal_board', async args => {
        const file = await managedBoard(stringArgument(args, 'file_path'), await recentIndex())
        await revealFile(file)
        return { file }
      }],
      ['export_live_canvas_component', async (args, sidebar) => {
        if (!sidebar) throw new BridgeError(403, '请从当前 DSH 的 PenX 面板导出。')
        bridge.requireSidebar(sidebar)
        const canvasId = stringArgument(args, 'canvas_id')
        const session = [...bridge.sessions.values()].find(s => s.clientSidebar === sidebar && s.canvas.matchesId(canvasId))
        const state = session?.canvas.status()
        const revision = stringArgument(args, 'expected_revision')
        if (!state || state.mode !== 'live' || state.revision !== revision) throw new BridgeError(409, '画板版本已变化，请重新选择图层再导出。')
        const ids = listArgument(args, 'node_ids')
        const selection = new Set(state.selection.filter(isObject).map(node => node.id))
        if (!ids.length || selection.size !== ids.length || new Set(ids).size !== ids.length || ids.some(id => !selection.has(id))) throw new BridgeError(409, '选区已变化，请重新选择要导出的图层。')
        const label = args.output_name === undefined ? componentExportLabel(state.file)
          : folderName(stringArgument(args, 'output_name'))
        const out = args.output_parent_directory === undefined
          ? args.output_directory === undefined
            ? await nextDraftPath(dirname(state.file), label, undefined, '')
            : stringArgument(args, 'output_directory')
          : await nextDraftPath(await existingDirectory(stringArgument(args, 'output_parent_directory')), label, undefined, '')
        const { exportDesignAssets } = await import('../render/export-assets')
        try {
          const summary = exportSummary(await exportDesignAssets(root, { file_path: state.file, expected_revision: revision, node_ids: ids, output_directory: out, format: 'component' }))
          const token = registerExport(summary.outputDirectory)
          return { ...summary, ...(summary.previewFile && { previewUrl: `${this.bridge.baseUrl}/v1/export/${token}/${summary.previewFile}` }) }
        } catch (error) { throw exportFailure(error) }
      }],
      ['reveal_live_canvas_directory', async args => {
        await revealDirectory(await existingDirectory(stringArgument(args, 'directory')))
        return { ok: true }
      }],
      ['start_live_canvas_file_picker', args => this.startPicker(args)],
      ['poll_live_canvas_file_picker', args => this.pollPicker(args)],
      ['poll_live_canvas_workspace', (args, sidebar) => serial(async () => {
        const files = listArgument(args, 'files')
        const viewId = stringArgument(args, 'view_id')
        const token = stringArgument(args, 'token')
        const active = args.active_file
        const close = booleanArgument(args, 'close')
        if (!validViewField(viewId) || !validViewField(token) || files.length > MAX_OPEN_FILES) throw new BridgeError(400, 'Invalid PenX workspace session.')
        if (active != null && (typeof active !== 'string' || !files.includes(active))) throw new BridgeError(400, 'Active PenX file must be an open tab.')
        if (sidebar !== undefined && (bridge.requireSidebar(sidebar) !== viewId || sidebar !== token)) throw new BridgeError(403, 'Invalid PenX sidebar workspace session.')
        if (close && sidebar !== undefined) this.webImport.cancel(sidebar)
        try { return { open: await registry.pollWorkspace(viewId, token, files, active ?? null, validViewField(args.ui_build) ? args.ui_build : null, close) } }
        catch (error) { throw new BridgeError(400, errorMessage(error)) }
      })],
      ['add_live_canvas_files', args => {
        const viewId = stringArgument(args, 'view_id')
        const files = listArgument(args, 'files')
        if (!validViewField(viewId)) throw new BridgeError(400, 'Use the workspace viewId from live_canvas_status.')
        let queued: boolean
        try { queued = registry.localOpenFiles(viewId, files) }
        catch (error) { throw new BridgeError(400, errorMessage(error)) }
        if (!queued) throw new BridgeError(404, '找不到这个 PenX 工作区。')
        return { ok: true }
      }],
    ])
  }

  async dispatch(name: string, args: JsonObject, sidebar?: string) {
    const run = this.tools.get(name)
    if (!run) throw new BridgeError(404, `unknown host tool: ${name}`)
    const hint = boardHints.get(name)
    if (!hint) return run(args, sidebar)
    try { return { ok: true, error: null, hint: null, ...await run(args, sidebar) as JsonObject } }
    catch (error) { return { ok: false, error: errorMessage(error), hint } }
  }

  closeSidebar(sidebar: string) {
    this.webImport.cancel(sidebar)
    return this.bridge.closeSidebar(sidebar)
  }

  private async openSavedDraft(label: string, data: JsonObject, openFiles: string[], sidebar?: string) {
    if (sidebar !== undefined) this.bridge.requireSidebar(sidebar)
    const taken = await this.bridge.openFiles()
    for (const file of openFiles) taken.add(file)
    const copy = { ...data, fileToken: randomUUID() }
    for (;;) {
      const file = await nextDraftPath(undefined, label.replace(/[/\\\0]/gu, ' '), taken)
      try { await commitDesign(file, copy, { createOnly: true, indent: 2 }) }
      catch (error) {
        if (!errorMessage(error).startsWith('design already exists:')) throw error
        taken.add(file)
        continue
      }
      return this.binding(await this.bridge.open(file, sidebar))
    }
  }

  private binding(session: CanvasSession) {
    const { canvas } = session
    return { file: canvas.file, url: `${this.bridge.baseUrl}/v1/canvas/${session.id}`, token: canvas.token,
      ...(!exists(canvas.file) && { unsavedDraft: true }) }
  }

  async thumbnails(args: JsonObject, onReady?: (file: string, result: JsonObject) => void) {
    const items = args.entries
    if (!Array.isArray(items) || items.length > 40 || !items.every(isObject)) throw new BridgeError(400, 'entries must be a list of at most 40 objects')
    const entries = await thumbnailPaths(items.map(item => this.thumbnailEntry(item)))
    const thumbnails = await cachedThumbnails(this.bridge.root, entries, join(workspaceState(), 'thumbs'),
      onReady && ((index, result) => onReady(entries[index]!.requested, result)))
    return { thumbnails: Object.fromEntries(entries.map((entry, index) => [entry.requested, thumbnails[index]])) }
  }

  private thumbnailEntry(args: JsonObject) {
    return { file_path: stringArgument(args, 'file_path'), version: stringArgument(args, 'version') }
  }

  private startPicker(args: JsonObject) {
    const id = stringArgument(args, 'request_id')
    const { initial_file: initial, initial_directory: initialDirectory, mode } = args
    if (initial != null && typeof initial !== 'string') throw new BridgeError(400, 'initial_file must be a string')
    if (initialDirectory != null && typeof initialDirectory !== 'string') throw new BridgeError(400, 'initial_directory must be a string')
    if (mode != null && mode !== 'directory') throw new BridgeError(400, 'mode must be "directory"')
    if (!validViewField(id)) throw new BridgeError(400, 'Invalid PenX file picker session.')
    if (this.pickers.has(id)) return { ok: true }
    const picker: Picker = { controller: new AbortController(), outcome: null }
    this.pickers.set(id, picker)
    const selecting = mode === 'directory'
      ? selectNativeDirectory(this.bridge.root, initialDirectory ?? undefined, picker.controller.signal)
      : selectNativeFiles(this.bridge.root, initial ?? undefined, picker.controller.signal)
    void selecting.then(paths => {
      picker.outcome = paths.length ? { state: 'selected', files: paths } : { state: 'cancelled' }
    }, error => { picker.outcome = { state: 'error', message: errorMessage(error) } })
    return { ok: true }
  }

  private pollPicker(args: JsonObject) {
    const id = stringArgument(args, 'request_id')
    const cancel = booleanArgument(args, 'cancel')
    const picker = this.pickers.get(id)
    if (!picker || cancel) {
      picker?.controller.abort()
      this.pickers.delete(id)
      return { state: 'cancelled' }
    }
    if (!picker.outcome) return { state: 'pending' }
    this.pickers.delete(id)
    if (picker.outcome.state === 'error') throw new BridgeError(500, picker.outcome.message)
    return picker.outcome
  }

  close() {
    this.webImport.cancel()
    for (const picker of this.pickers.values()) picker.controller.abort()
    this.pickers.clear()
  }
}
