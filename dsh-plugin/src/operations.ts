import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { actorLabel, liveActor } from './actor'
import { applyOps, BatchError, changedTargets, DOC_VERSION, PAGE_VERSION, inspectDocument as inspectDesignData, lostOverridePaths, newId, newIssues } from './design/index'
import { commitDesign, readDesign, RevisionConflict } from './design-storage'
import type { PrepareComponentPreview } from './host/component-preview'
import { canvasRoutes, callLiveCanvas, inspectDraft, liveCanvasStatus, notifySavedPanels, openBoard, openLiveCanvas, readDraft } from './host/index'
import { recentIndex } from './host/workspace'
import { workspaceState } from './host/shared'
import { compactStyleTokens, searchStyleIndex, styleContext, styles } from './host/catalog'
import { templateResources } from './host/templates'
import { designPath, errorCode, isObject, isSnapshot, parseExactDocument, readErrorMessage, requireUniqueKeys, type JsonObject } from './mcp-document'
import { exportFrame, renderFrame } from './render/index'
import { importPageState } from './import/page-state'
import { describeDevSource, importDevState } from './import/dev-source'
import { importElectronWindow, listElectronWindows } from './import/electron'
import { preparePageCapture } from './import/prepare-capture'

const issueLimit = 25

interface EditOptions {
  root?: string
  expectedRevision?: string
  frameId?: string | null
  dryRun?: boolean
  actor?: unknown
}

function cliFailure(error: unknown, details: JsonObject = {}): Error {
  const context = error instanceof RevisionConflict ? { code: error.code }
    : error instanceof BatchError ? { operation: error.number, op: error.operation } : {}
  return new Error(JSON.stringify({ ok: false, error: readErrorMessage(error), ...context, ...details }), { cause: error })
}

export async function editDesign(file: string, operations: JsonObject[], options: EditOptions = {}) {
  try {
    const current = await readDesign(file).catch(async error => {
      const draft = errorCode(error) === 'ENOENT' && options.root && await readDraft(options.root, file)
      if (!draft) throw error
      return draft
    })
    const unsaved = !('raw' in current)
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) throw new RevisionConflict()
    const exact = 'raw' in current ? parseExactDocument(current.raw) : null
    if (exact) requireUniqueKeys(exact)
    const next: JsonObject = exact?.data ?? structuredClone(current.data)
    const before = inspectDesignData(current.data)
    const results = applyOps(next, operations, options.frameId)
    // Validation and panel notifications see the normal JS view. Only the exact copy is committed.
    const projected: JsonObject = exact?.hasPreciseNumbers ? JSON.parse(JSON.stringify(next)) : next
    const after = inspectDesignData(projected)
    const problems = newIssues(before.errors, after.errors)
    if (results.some(result => result.op === 'move')) problems.push(...lostOverridePaths(current.data, projected))
    if (problems.length) {
      throw cliFailure(new Error('edit would introduce .pen errors; see problems'), {
        problems: problems.slice(0, issueLimit), problemCount: problems.length,
      })
    }
    const warnings = newIssues(before.warnings, after.warnings)
    let revision = current.revision
    const nonempty = ['children', 'variables', 'themes', 'imports'].some(key => {
      const value = next[key]
      return (isObject(value) || Array.isArray(value)) && Object.keys(value).length > 0
    })
    if (!options.dryRun && results.length && (!unsaved || nonempty)) {
      if (isSnapshot(file)) throw new Error('History snapshots are read-only. Save an editable copy to a new path.')
      const committed = await commitDesign(file, next, {
        expectedRevision: current.revision, createOnly: unsaved, preservesExactNumbers: exact?.hasPreciseNumbers,
      })
      revision = committed.revision
    }
    const state: JsonObject = { ok: true, revision }
    if (!options.dryRun && revision !== current.revision) {
      try {
        const actor = isObject(options.actor) && actorLabel(options.actor.name, 48) ? liveActor(options.actor) : undefined
        const panels = await notifySavedPanels(file, {
          savedRevision: revision, ...changedTargets(current.data, projected, operations, results), ...(actor && { actor }),
        })
        if (panels) state.panelSync = { state: 'queued', panels }
      } catch {
        // A panel may close after the file commit.
        state.panelSync = { state: 'unconfirmed' }
      }
    }
    if (options.dryRun) state.dryRun = true
    if (warnings.length) Object.assign(state, { warnings: warnings.slice(0, issueLimit), warningCount: warnings.length })
    return { ...state, revision, baseRevision: current.revision, applied: options.dryRun ? 0 : results.length, results }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('{"ok":false,')) throw error
    throw cliFailure(error)
  }
}

export async function createBoard(file: string, args: JsonObject): Promise<JsonObject> {
  const rootId = newId()
  const root = {
    type: 'frame', id: rootId, name: args.name || 'Page 1', x: 0, y: 0,
    width: args.width ?? 1200, height: args.height ?? 800, layout: 'none', clip: true,
  }
  const page = typeof args.page_name === 'string' && args.page_name.length > 0
    ? { type: 'page', id: newId(new Set([rootId])), name: args.page_name, children: [root] } : undefined
  const data = { version: page ? PAGE_VERSION : DOC_VERSION, children: [page ?? root] }
  const { revision } = await commitDesign(file, data, { createOnly: true })
    .catch(error => { throw cliFailure(error) })
  return { ok: true, file, rootId, revision, ...(page && { pageId: page.id }) }
}

export async function createDesign(args: JsonObject): Promise<JsonObject> {
  const { file } = await designPath(String(args.file_path))
  return createBoard(file, args)
}

export async function lintDesign(args: JsonObject): Promise<JsonObject> {
  const { file } = await designPath(String(args.file_path))
  const { data } = await readDesign(file)
  const { errors, warnings, count } = inspectDesignData(data)
  const limit = typeof args.limit === 'number' ? args.limit : issueLimit
  return {
    ok: errors.length === 0 && (!args.strict || warnings.length === 0),
    problems: errors.slice(0, limit), problemCount: errors.length,
    warnings: warnings.slice(0, limit), warningCount: warnings.length, nodes: count,
  }
}

export async function applyBatch(args: JsonObject, meta?: JsonObject, root?: string): Promise<JsonObject> {
  const { file } = await designPath(String(args.file_path))
  const frameId = typeof args.frame_id === 'string' ? args.frame_id : null
  if (Boolean(args.document_wide) === Boolean(frameId)) {
    throw new Error('Pass frame_id for scoped editing, or pass document_wide=true by itself.')
  }
  const result = await editDesign(file, args.operations as JsonObject[], {
    root, expectedRevision: String(args.expected_revision), frameId, dryRun: args.dry_run === true,
    actor: args.actor ?? meta?.['penx/actor'],
  })
  const diskState = args.dry_run ? 'dry_run' : result.revision !== result.baseRevision ? 'saved' : 'unchanged'
  return {
    ...result, ...(diskState === 'saved' && !('panelSync' in result) && { panelSync: { state: 'unconfirmed' } }),
    ...(typeof args.result_limit === 'number' && result.results.length > args.result_limit && {
      resultCount: result.results.length, results: result.results.slice(0, args.result_limit),
    }),
    file, frameId, diskState, scope: args.document_wide ? 'document' : 'frame',
  }
}

async function markdownFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error
    return []
  })
  return entries.filter(item => item.isFile() && item.name.endsWith('.md')).map(item => item.name.slice(0, -3)).sort()
}

const skillTextBudget = 8192
const skillJson = (value: unknown) => JSON.stringify(value) + '\n'

function skillInteger(value: unknown, name: string, fallback: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`)
  }
  return value
}

async function compactTemplateIndex(root: string, args: JsonObject) {
  const offset = skillInteger(args.offset, 'offset', 0)
  const limit = skillInteger(args.limit, 'limit', 20, 1, 50)
  if (args.query !== undefined && (typeof args.query !== 'string' || !args.query.trim())) {
    throw new Error('query must be a non-empty string.')
  }
  const rows = searchStyleIndex(root, typeof args.query === 'string' ? args.query : '')
  const page: typeof rows = []
  const result = (assets: object) => skillJson({ total: rows.length, offset,
    nextOffset: offset + page.length < rows.length ? offset + page.length : null, styles: page, ...assets })
  let assets: object = {}
  if (args.query === undefined) {
    if (offset === 0 || args.detail === 'full') {
      const resources = await compactTemplateResources(root)
      // Keep an oversized path table accessible without crowding out the first style.
      assets = args.detail === 'full' || skillJson(resources).length <= skillTextBudget / 2 ? resources
        : { resourcesRead: { name: 'templates', detail: 'full', limit: 1 } }
    } else {
      assets = { resourcesRead: { name: 'templates', limit: 1 } }
    }
  }
  for (const row of rows.slice(offset, offset + limit)) {
    page.push(row)
    if (args.detail !== 'full' && result(assets).length > skillTextBudget) {
      page.pop()
      if (!page.length) {
        // Keep pagination advancing even if an engine supplied abnormally long labels.
        page.push({ ...row, name: row.name.slice(0, 160), style: row.style.slice(0, 160) })
        if (result(assets).length > skillTextBudget) {
          throw new Error('This engine has an oversized style index entry. Use detail="full" with limit=1.')
        }
      }
      break
    }
  }
  return result(assets)
}

async function compactTemplateResources(root: string) {
  const { source, examples, libraries } = await templateResources(root)
  const fileRoots: string[] = []
  const files: { rootIndex: number; path: string }[] = []
  const indexes = new Map<string, number>()
  function fileIndex(file: string | undefined) {
    if (file === undefined) return undefined
    const existing = indexes.get(file)
    if (existing !== undefined) return existing
    const fromRuntime = relative(root, file)
    const inRuntime = fromRuntime !== '..' && !fromRuntime.startsWith(`..${sep}`) && !isAbsolute(fromRuntime)
    const base = inRuntime ? root : dirname(file)
    const knownRoot = fileRoots.indexOf(base)
    const rootIndex = knownRoot === -1 ? fileRoots.push(base) - 1 : knownRoot
    const index = files.push({ rootIndex, path: relative(base, file) }) - 1
    indexes.set(file, index)
    return index
  }
  return {
    source,
    examples: examples.map(({ filePath, ...example }) => ({ ...example, fileIndex: fileIndex(filePath) })),
    libraries: libraries.map(({ filePath, exampleFilePath, ...library }) => ({
      ...library, fileIndex: fileIndex(filePath), exampleFileIndex: fileIndex(exampleFilePath),
    })),
    files, fileRoots,
  }
}

function styleGuidePage(id: string, guide: string, start: number, section = 'guide') {
  const offset = Math.min(start, guide.length)
  function result(end: number) {
    // Keep supplementary Unicode characters intact across page boundaries.
    if (end > offset && end < guide.length && /[\uDC00-\uDFFF]/u.test(guide[end]!)) end--
    return skillJson({ id, section, total: guide.length, offset,
      nextOffset: end < guide.length ? end : null, guide: guide.slice(offset, end) })
  }
  let min = offset
  let max = Math.min(guide.length, offset + skillTextBudget)
  while (min < max) {
    const end = Math.ceil((min + max) / 2)
    if (result(end).length <= skillTextBudget) min = end
    else max = end - 1
  }
  const page = result(min)
  if (page.length > skillTextBudget || (min === offset && offset < guide.length)) {
    throw new Error('The style identifier exceeds the guide page budget. Request this style with detail="full".')
  }
  return page
}

function readStyleSkill(root: string, name: string, args: JsonObject) {
  const id = name.slice('style/'.length)
  let entry: ReturnType<typeof styleContext>
  try { entry = styleContext(root, id) }
  catch { throw new Error('Choose a style ID from read_penx_skill with name="templates".') }
  if (args.section !== undefined) {
    if (args.section !== 'guide') throw new Error('section must be "guide".')
    return styleGuidePage(id, entry.guide ?? '', skillInteger(args.offset, 'offset', 0))
  }
  if (args.detail === 'full') return JSON.stringify(entry, null, 2) + '\n'
  const tokens = compactStyleTokens(entry)
  const summary = skillJson({ ...tokens, guide: entry.guide })
  if (summary.length <= skillTextBudget) return summary
  const guide = entry.guide ?? ''
  const followup = {
    ...(guide && { guideLength: guide.length, guideRead: { name, section: 'guide' } }),
    fullRead: { name, detail: 'full' },
  }
  const withExcerpt = skillJson({ ...tokens, guidePreview: guide.slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, ''), ...followup })
  if (withExcerpt.length <= skillTextBudget) return withExcerpt
  const minimal = skillJson({ ...tokens, ...followup })
  if (minimal.length <= skillTextBudget) return minimal
  return skillJson({ id, name: entry.name.slice(0, 160), style: entry.style.slice(0, 160), primaryColor: tokens.primaryColor?.slice(0, 80), ...followup })
}

async function readWorkflowSkill(root: string, args: JsonObject) {
  const doc = await readFile(join(root, 'SKILL.md'), 'utf8')
  if (args.section === undefined && args.detail !== 'full') {
    const headings = [...doc.matchAll(/^#{1,2} .*$/gmu)].map(match => ({ title: match[0].replace(/^#+ /u, ''), offset: match.index! }))
    return skillJson({
      id: 'local', total: doc.length,
      sections: headings.map((heading, index) => ({
        ...heading, length: (headings[index + 1]?.offset ?? doc.length) - heading.offset,
        read: { name: 'local', section: 'workflow', offset: heading.offset },
      })),
      full: { name: 'local', detail: 'full' },
    })
  }
  if (args.section !== undefined && args.section !== 'workflow') throw new Error('section must be "guide" or "workflow".')
  if (args.section === undefined) return doc
  return styleGuidePage('local', doc, skillInteger(args.offset, 'offset', 0), 'workflow')
}

export async function readPenxSkill(root: string, name: string | null = 'local', args: JsonObject = {}): Promise<string> {
  if (args.detail !== undefined && args.detail !== 'summary' && args.detail !== 'full') throw new Error('detail must be "summary" or "full".')
  const base = join(root, 'official-skills')
  const guide = join(base, 'guide')
  if (!name) {
    const [skills, guides] = await Promise.all([markdownFiles(base), markdownFiles(guide)])
    return skillJson({ workflow: 'penx skill local', templates: 'penx skill templates', skills, guides,
      formatGuide: guides.find(guideName => /^(?:(?:pen|pencil)-)?format(?:-guide)?$/iu.test(guideName)) ?? null,
      styles: [...styles(root).keys()] })
  }
  const requested = name.replace(/\.md$/u, '')
  if (requested === 'local') return readWorkflowSkill(root, args)
  if (requested === 'templates') return compactTemplateIndex(root, args)
  if (requested.startsWith('style/')) return readStyleSkill(root, requested, args)
  const slug = requested.replace(/^guide\//u, '')
  if (!slug || /[/\\]/u.test(slug)) throw new Error('use a skill or guide name from `penx skill`')
  for (const folder of requested.startsWith('guide/') ? [guide] : [base, guide]) {
    const markdown = await readFile(join(folder, slug + '.md'), 'utf8').catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error
      return null
    })
    if (markdown !== null) return markdown + '\n'
  }
  if (/^(?:(?:pen|pencil)-)?format(?:-guide)?$/iu.test(slug)) {
    throw new Error('This PenX package does not bundle a .pen format guide. Read name="local" for the workflow or name=null to list local references.')
  }
  throw new Error(`skill or guide not found: ${name} (see \`penx skill\` for the list)`)
}

async function listBoards(args: JsonObject) {
  const directory = args.directory
  let candidates: string[]
  if (directory == null) {
    const folder = join(workspaceState(), 'Drafts')
    const [index, names] = await Promise.all([recentIndex(), readdir(folder).catch(error => {
      if (errorCode(error) === 'ENOENT') return []
      throw error
    })])
    candidates = [...index.keys(), ...names.map(name => join(folder, name))]
  } else {
    if (typeof directory !== 'string') throw new Error('directory must be an absolute path.')
    const folder = directory.startsWith('~/') ? join(homedir(), directory.slice(2)) : directory === '~' ? homedir() : directory
    if (!isAbsolute(folder)) throw new Error('directory must be an absolute path.')
    candidates = (await readdir(folder)).map(name => join(folder, name))
  }
  const boards = new Map<string, { file: string; name: string; mtime: number; size: number }>()
  for (const candidate of candidates) {
    const path = await designPath(candidate).catch(() => null)
    if (!path || isSnapshot(path.file) || boards.has(path.file)) continue
    const info = await stat(path.file).catch(() => null)
    if (info?.isFile()) boards.set(path.file, { file: path.file, name: basename(path.file), mtime: Math.floor(info.mtimeMs), size: info.size })
  }
  const all = [...boards.values()].sort((a, b) => b.mtime - a.mtime || (a.file < b.file ? -1 : 1))
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
  if (args.query !== undefined && !query) throw new Error('query must be a non-empty string.')
  const matched = query ? all.filter(board => board.name.toLowerCase().includes(query) || board.file.toLowerCase().includes(query)) : all
  const offset = skillInteger(args.offset, 'offset', 0)
  const limit = skillInteger(args.limit, 'limit', 20, 1, 200)
  const page = matched.slice(offset, offset + limit)
  return {
    boards: page, total: matched.length, offset, limit,
    hasMore: offset + page.length < matched.length,
    nextOffset: offset + page.length < matched.length ? offset + page.length : null,
  }
}

export async function runTool(root: string, name: string, args: JsonObject, meta?: JsonObject, signal?: AbortSignal,
  prepareComponentPreview?: PrepareComponentPreview): Promise<unknown> {
  switch (name) {
    case 'prepare_page_capture': {
      if (!isAbsolute(String(args.directory))) throw new Error('directory must be an absolute path.')
      return preparePageCapture(root, String(args.directory))
    }
    case 'list_page_states': {
      if ([args.source_file, args.electron_endpoint].filter(value => value !== undefined).length !== 1) {
        throw new Error('Choose exactly one of source_file and electron_endpoint.')
      }
      if (args.electron_endpoint !== undefined) return listElectronWindows(args.electron_endpoint, signal)
      return describeDevSource(root, String(args.source_file))
    }
    case 'import_page_state': {
      const captureFile = args.capture_file as string | undefined
      const sourceFile = args.source_file as string | undefined
      const endpoint = args.electron_endpoint
      if ([sourceFile, captureFile, args.url, endpoint].filter(value => value !== undefined).length !== 1) throw new Error('Choose exactly one of source_file, capture_file, url, and electron_endpoint.')
      if (!args.url && (args.viewport !== undefined || args.wait !== undefined)) throw new Error('viewport and wait apply only to an anonymous URL.')
      if (args.selector !== undefined && args.url === undefined && endpoint === undefined) throw new Error('selector requires url or electron_endpoint.')
      if ((args.target_id === undefined) !== (endpoint === undefined)) throw new Error('electron_endpoint and target_id must be provided together.')
      if (args.state && !sourceFile) throw new Error('state requires a running app source_file.')
      if (captureFile && !isAbsolute(captureFile)) throw new Error('capture_file must be an absolute path.')
      let out = args.file_path as string | undefined
      if (out && !isAbsolute(out)) throw new Error('file_path must be an absolute .pen path.')
      if (!out) {
        const drafts = join(workspaceState(), 'Drafts')
        await mkdir(drafts, { recursive: true, mode: 0o700 })
        out = join(drafts, `网页导入-${newId()}.pen`)
      }
      const expectedText = args.expected_text as string | undefined
      if (endpoint !== undefined) return importElectronWindow(root, { endpoint, target: args.target_id, selector: args.selector, out, expectedText, signal })
      if (sourceFile) return importDevState(root, sourceFile, args.state as string | undefined, out, expectedText, signal)
      return importPageState(root, { url: args.url as string | undefined, viewport: args.viewport as string | undefined,
        wait: args.wait as number | undefined, selector: args.selector as string | undefined, captureFile, out, expectedText, signal })
    }
    case 'read_penx_skill': return readPenxSkill(root, args.name as string | null | undefined, args)
    case 'create_design': return createDesign(args)
    case 'lint_design': {
      const result = await lintDesign(args)
      if (!result.ok) throw new Error(JSON.stringify(result, null, 2))
      return result
    }
    case 'apply_batch': return applyBatch(args, meta, root)
    case 'screenshot_frame': {
      if (args.output_path !== undefined && args.output_path !== null) return exportFrame(root, args)
      const { metadata, png } = await renderFrame(root, args)
      return [{ type: 'text', text: JSON.stringify(metadata) }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]
    }
    case 'export_design_assets': {
      const { exportDesignAssets } = await import('./render/export-assets')
      return exportDesignAssets(root, args, signal, prepareComponentPreview)
    }
    case 'review_frames': {
      const { reviewFrames } = await import('./render/review')
      return reviewFrames(root, args, signal)
    }
    case 'measure_frame': {
      const { measureFrame } = await import('./render/measure')
      return measureFrame(root, args, signal)
    }
    case 'inspect_style': {
      const { inspectStyle } = await import('./render/measure')
      return inspectStyle(root, args, signal)
    }
    case 'list_boards': return listBoards(args)
    case 'open_board': return openBoard(root, args)
    case 'open_live_canvas': return openLiveCanvas(root, args)
    case 'live_canvas_status': return liveCanvasStatus(root, args)
    case 'call_live_canvas': return callLiveCanvas(root, args, meta)
    case 'canvas_routes': return canvasRoutes(root)
    case 'inspect_draft': return inspectDraft(root, args)
    default: throw new Error(`Unknown PenX tool: ${name}`)
  }
}
