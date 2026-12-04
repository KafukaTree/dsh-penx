import { constants } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { pageImportRuntime, parseWebpageUrl, webpageName } from '../import'
import { importPageState } from '../import/page-state'
import type { JsonObject } from '../mcp-document'
import { BridgeError, errorCode, errorMessage, listArgument, penPath, workspaceState } from './shared'
import type { BridgeState } from './state'
import { nextDraftPath, openCapacity } from './workspace'

type Imported = Extract<Awaited<ReturnType<typeof importPageState>>, { ok: true }>

export class WebImport {
  private active: { sidebar: string; controller: AbortController } | undefined

  constructor(private readonly bridge: BridgeState) {}

  async status(sidebar: string | undefined) {
    this.requireSidebar(sidebar)
    const setup = await pageImportRuntime(this.bridge.root)
    return 'message' in setup ? { available: false, captureAvailable: true, message: setup.message }
      : { available: true, captureAvailable: true }
  }

  cancelFromPanel(sidebar: string | undefined) {
    this.requireSidebar(sidebar)
    this.cancel(sidebar)
    return { ok: true }
  }

  async run(args: JsonObject, sidebar: string | undefined) {
    const { viewId, sidebar: activeSidebar } = this.requireSidebar(sidebar)
    if (this.active) throw new BridgeError(409, '正在导入另一个网页，请稍后再试。')
    const { capture_file: captureFile } = args
    if (Object.hasOwn(args, 'capture') || (args.url !== undefined) === (captureFile !== undefined)) {
      throw new BridgeError(400, '请选择一个网页地址或采集文件。')
    }
    if (captureFile !== undefined && (typeof captureFile !== 'string' || !isAbsolute(captureFile) || !captureFile.toLowerCase().endsWith('.penx-capture.json') || captureFile.includes('\0'))) {
      throw new BridgeError(400, '请输入本机 .penx-capture.json 采集文件的绝对路径。')
    }
    const page = typeof args.url === 'string' && args.url.length <= 8192 ? parseWebpageUrl(args.url) : null
    if (args.url !== undefined && !page) throw new BridgeError(400, '请输入有效的 HTTP 或 HTTPS 网页地址，且地址中不要包含用户名或密码。')
    const expected = args.expected_text
    if (expected !== undefined && (typeof expected !== 'string' || !expected.trim() || expected.length > 256)) throw new BridgeError(400, '用于确认状态的文字应为 1–256 个字符。')
    const requested = listArgument(args, 'open_files').map(penPath)
    openCapacity(requested)
    const controller = new AbortController()
    const { signal } = controller
    this.active = { sidebar: activeSidebar, controller }
    try {
      await this.checkCapacity(viewId, activeSidebar, requested)
      const drafts = join(workspaceState(), 'Drafts')
      await mkdir(drafts, { recursive: true, mode: 0o700 })
      const scratch = await mkdtemp(join(drafts, '.web-import-stage-'))
      try {
        const result = await importPageState(this.bridge.root, { url: page?.href, captureFile,
          expectedText: expected, viewport: '1440x900', wait: 800, signal, out: join(scratch, 'import.pen') })
        signal.throwIfAborted()
        if (!result.ok) return { status: result.status, reason: result.reason, verification: result.verification, warnings: result.warnings }
        return await this.bridge.serial(async () => {
          signal.throwIfAborted()
          this.bridge.requireSidebar(activeSidebar)
          await this.checkCapacity(viewId, activeSidebar, requested)
          const draftName = webpageName(page ?? new URL(result.url))
          const session = await this.saveDraft(result, drafts, draftName, requested, activeSidebar, signal)
          return { session, status: result.status, verification: result.verification, warnings: result.warnings }
        })
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    } catch (error) {
      if (signal.aborted) throw new BridgeError(409, '网页导入已取消。')
      if (error instanceof BridgeError) throw error
      if (captureFile && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(errorCode(error) ?? '')) throw new BridgeError(400, '无法读取该采集文件，请检查绝对路径和文件权限。')
      if (errorMessage(error).startsWith('Invalid page capture.')) throw new BridgeError(400, `采集文件无效。${errorMessage(error)}`)
      throw new BridgeError(500, '无法转换网页或保存导入草稿。')
    } finally {
      this.active = undefined
    }
  }

  cancel(sidebar?: string) {
    if (sidebar === undefined || this.active?.sidebar === sidebar) this.active?.controller.abort()
  }

  private requireSidebar(sidebar: string | undefined) {
    if (sidebar === undefined) throw new BridgeError(403, '请从 PenX 侧栏使用网页导入。')
    return { sidebar, viewId: this.bridge.requireSidebar(sidebar) }
  }

  private async checkCapacity(viewId: string, sidebar: string, fallback: string[]) {
    const workspace = (await this.bridge.registry.workspaces()).find(workspace => workspace.viewId === viewId)
    const attached = [...this.bridge.sessions.values()].filter(session => session.sidebars.has(sidebar)).map(session => session.canvas.file)
    openCapacity([...(workspace?.files ?? fallback), ...attached])
  }

  private async saveDraft(result: Imported, drafts: string, hostname: string, requested: string[], sidebar: string, signal: AbortSignal) {
    const taken = await this.bridge.openFiles()
    for (const file of requested) taken.add(file)
    const assets = result.assetDirectory && join(drafts, basename(result.assetDirectory))
    let published = false
    let ownedAssets = false
    try {
      if (assets && result.assetDirectory) {
        await mkdir(assets, { mode: 0o700 })
        ownedAssets = true
        for (const entry of await readdir(result.assetDirectory)) {
          signal.throwIfAborted()
          await copyFile(join(result.assetDirectory, entry), join(assets, entry), constants.COPYFILE_EXCL)
        }
      }
      for (;;) {
        const file = await nextDraftPath(drafts, hostname, taken)
        signal.throwIfAborted()
        try { await link(result.out, file) }
        catch (error) {
          if (errorCode(error) !== 'EEXIST') throw error
          taken.add(file)
          continue
        }
        published = true
        try { return await this.bridge.open(file, sidebar) }
        catch { throw new BridgeError(500, '网页已保存为草稿，请从家园打开。') }
      }
    } finally {
      if (assets && ownedAssets && !published) await rm(assets, { recursive: true, force: true })
    }
  }
}
