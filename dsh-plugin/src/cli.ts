import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { inspectDocument } from './design/index'
import { readDesign, recordSnapshot, trackHistory } from './design-storage'
import {
  childNodes, designPath, errorCode, historyInfo, isObject, loadDocument, nodeIdentity, pythonQuote,
  readErrorMessage, requireNodePath, type JsonObject,
} from './mcp-document'
import { documentSummary, limitDepth, treeRows } from './mcp-read'
import { createBoard, editDesign, runTool } from './operations'
import { nativeExport, render, screenshot } from './render/index'
import { currentCodexActor } from './cli/codex-actor'
import { commandHelp, failureUsage, parseCommand, UsageError, type Arguments, type Command, type Option } from './cli/arguments'
import { matchingNodes } from './cli/find'
import { diagnoseImport, formatImportDiagnosis } from './cli/import-doctor'
import { importPage } from './import'

const ISSUE_LIMIT = 25
const file = ['file']
const id: Option = { type: 'string' }
const requiredId: Option = { ...id, required: true }
const parent: Option = { type: 'string', description: 'parent ID or null for the document root' }
const expectRevision: Option = { type: 'string', description: 'require the inspected file revision' }
const depth: Option = { type: 'integer', nonnegative: true, description: 'maximum child depth' }
const limit: Option = { type: 'integer', nonnegative: true, description: 'maximum number of results' }
const width: Option = { type: 'integer', default: '1200' }
const height: Option = { type: 'integer', default: '800' }
const out: Option = { type: 'string' }
const electronEndpoint: Option = { type: 'string', description: 'explicit loopback HTTP origin of the Electron DevTools endpoint' }
const selectionOptions = {
  id: { ...requiredId, multiple: true, description: 'selected ID, repeat for each item' },
  'expect-revision': { ...expectRevision, required: true }, out: { ...out, required: true },
}
const nativeFormats = ['PNG', 'SVG', 'PDF', 'JPEG', 'WEBP'] as const

function json(value: unknown, pretty = false): void {
  console.log(JSON.stringify(value, null, pretty ? 2 : undefined))
}

function parentId(args: Arguments): string | null {
  const value = args.text('parent')
  return value === 'null' ? null : value ?? null
}

async function readOps(path: string): Promise<unknown> {
  if (path !== '-') return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)))
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function edit(root: string, args: Arguments, operations: unknown, actor?: unknown) {
  const path = resolve(args.positional())
  const file = await realpath(args.positional()).catch(async error => {
    if (errorCode(error) !== 'ENOENT') throw error
    return (await designPath(path).catch(() => null))?.file ?? path
  })
  if (!Array.isArray(operations)) throw new Error('ops must be a JSON array of operations')
  const result = await editDesign(file, operations, {
    root, expectedRevision: args.text('expect-revision'), frameId: args.text('within'), dryRun: args.flag('dry-run'), actor,
  })
  const { baseRevision, applied, results, ...state } = result
  return { state, baseRevision, applied, results }
}

function splitPair(pair: string, option: string, format: string): [string, string] {
  const index = pair.indexOf('=')
  if (index === -1) throw new Error(`${option} expects ${format}, got ${pythonQuote(pair)}`)
  return [pair.slice(0, index).trim(), pair.slice(index + 1)]
}

function commands(root: string): Record<string, Command> {
  return {
    new: {
      description: 'create a .pen with one editable frame', positional: file,
      options: { width, height, name: { type: 'string', default: 'Page 1' },
        'page-name': { type: 'string', description: 'put the frame inside the first page of a 2.26 board' } },
      async run(args) {
        const path = resolve(args.positional())
        const target = join(await realpath(dirname(path)), basename(path))
        const result = await createBoard(target, { name: args.text('name'), page_name: args.text('page-name'),
          width: args.number('width'), height: args.number('height') })
        json({ ...result, file: path })
      },
    },
    info: {
      description: 'document summary', positional: file,
      async run(args) {
        const path = resolve(args.positional())
        let doc
        try {
          doc = await loadDocument(args.positional())
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw error
          const draft = await runTool(root, 'inspect_draft', { file_path: path }).catch(() => null)
          if (!isObject(draft) || draft.unsavedDraft !== true) throw error
          const { frame: _frame, ...summary } = draft
          json(summary, true)
          return
        }
        json(documentSummary(path, doc), true)
      },
    },
    tree: {
      description: 'indented node tree', positional: file, options: { id, depth, limit },
      async run(args) {
        const { data, numberSources } = await loadDocument(args.positional(), true)
        const nodeId = args.text('id')
        const roots = nodeId ? [requireNodePath(data, nodeId).at(-1)] : childNodes(data)
        const maxDepth = args.number('depth') ?? Infinity
        const maxRows = args.number('limit') ?? Infinity
        let rows = 0
        for (const node of roots) {
          for (const line of treeRows(node, maxDepth, numberSources)) {
            if (rows === maxRows) {
              console.log(`… limited to ${maxRows} rows; narrow with --id or --depth`)
              return
            }
            console.log(line)
            rows += 1
          }
        }
      },
    },
    show: {
      description: 'dump document or one node as JSON', positional: file, options: { id, depth },
      async run(args) {
        const { data } = await loadDocument(args.positional())
        const nodeId = args.text('id')
        const node = nodeId ? requireNodePath(data, nodeId).at(-1) : data
        const maxDepth = args.number('depth')
        json(maxDepth === undefined ? node : limitDepth(node, maxDepth), true)
      },
    },
    find: {
      description: 'find nodes by layer name, text content or type', positional: file, options: {
        name: { type: 'string' }, text: { type: 'string', description: 'literal substring of a text or note layer' },
        type: { type: 'string' }, within: { type: 'string', description: 'search a node and its descendants' },
        exact: { type: 'boolean', description: 'match the full name or text literally' }, limit,
      },
      async run(args) {
        const { data } = await loadDocument(args.positional())
        const filters = { name: args.text('name'), text: args.text('text'), type: args.text('type'),
          within: args.text('within'), exact: args.flag('exact') }
        const max = args.number('limit') ?? Infinity
        const hits = []
        for (const { node, textPreview } of matchingNodes(data, filters)) {
          if (hits.length === max) break
          const { id, type, name } = nodeIdentity(node)
          hits.push({ id, type, name, ...(textPreview !== undefined && { textPreview }) })
        }
        json(hits, true)
      },
    },
    add: {
      description: 'add a node under a parent ID', positional: file,
      options: { parent, json: { type: 'string', required: true, description: 'node JSON' }, 'expect-revision': expectRevision },
      async run(args) {
        const result = await edit(root, args, [{ op: 'add', parent: parentId(args), node: JSON.parse(args.required('json')) }])
        const added = result.results[0] as JsonObject
        json({ ...result.state, id: added.id, name: added.name })
      },
    },
    set: {
      description: 'update node properties', positional: file, options: {
        id: requiredId, json: { type: 'string', description: 'properties JSON to merge' },
        unset: { type: 'string', description: 'comma-separated properties to remove' }, 'expect-revision': expectRevision,
      },
      async run(args) {
        const nodeId = args.required('id')
        const changes: unknown = JSON.parse(args.text('json') || '{}')
        if (!isObject(changes)) throw new Error('--json must be a JSON object')
        const unset = (args.text('unset') ?? '').split(',').map(key => key.trim()).filter(Boolean)
        for (const key of unset) delete changes[key]
        const result = await edit(root, args, [{ op: 'update', id: nodeId, set: changes, unset }])
        json({ ...result.state, id: nodeId })
      },
    },
    del: {
      description: 'delete a node', positional: file, options: { id: requiredId, 'expect-revision': expectRevision },
      async run(args) {
        const nodeId = args.required('id')
        const result = await edit(root, args, [{ op: 'delete', id: nodeId }])
        const deleted = result.results[0] as JsonObject
        json({ ...result.state, deleted: nodeId, name: deleted.name })
      },
    },
    move: {
      description: 'move a node under another parent', positional: file,
      options: { id: requiredId, parent, index: { type: 'integer' }, 'expect-revision': expectRevision },
      async run(args) {
        const nodeId = args.required('id')
        const target = parentId(args)
        const result = await edit(root, args, [{ op: 'move', id: nodeId, parent: target, index: args.number('index') ?? null }])
        json({ ...result.state, moved: nodeId, parent: target })
      },
    },
    ops: {
      description: 'apply a JSON batch of ops', positional: ['file', 'ops_file'], options: {
        'dry-run': { type: 'boolean', description: 'validate the batch without saving' },
        within: { type: 'string', metavar: 'FRAME_ID', description: 'limit edits to this frame and its descendants' },
        actor: { type: 'string', description: 'JSON actor label for live panel feedback' }, 'expect-revision': expectRevision,
      },
      async run(args) {
        const input = args.text('actor')
        let actor: unknown
        if (input !== undefined) {
          try {
            actor = JSON.parse(input)
          } catch {
            throw new UsageError(`argument --actor: invalid JSON value: ${pythonQuote(input)}`)
          }
        }
        const result = await edit(root, args, await readOps(args.positional(1)), actor)
        json({ ...result.state, baseRevision: result.baseRevision, applied: result.applied, results: result.results }, true)
      },
    },
    var: {
      description: 'list or set variables', positional: file, options: {
        set: { type: 'string', multiple: true, description: 'name=value (value may be @file.json)' }, 'expect-revision': expectRevision,
      },
      async run(args) {
        const pairs = args.texts('set')
        if (!pairs.length) {
          const { data } = await loadDocument(args.positional())
          json(Object.hasOwn(data, 'variables') ? data.variables : {}, true)
          return
        }
        const operations = []
        for (const pair of pairs) {
          const [name, raw] = splitPair(pair, '--set', 'name=value')
          const value = raw.startsWith('@') ? JSON.parse(await readFile(raw.slice(1), 'utf8')) : raw
          operations.push({ op: 'setvar', name, value })
        }
        const result = await edit(root, args, operations)
        json({ ...result.state, set: result.results.map(item => (item as JsonObject).name) })
      },
    },
    render: {
      description: 'render to HTML + PNG preview', positional: file, options: {
        id, out, theme: { type: 'string', multiple: true, description: 'Axis=Value, e.g. Mode=Dark' },
        scale: { type: 'number', default: '2' }, width, height, bg: { type: 'string' },
        pdf: { type: 'boolean', description: 'also export PDF via Chrome print' },
        'html-only': { type: 'boolean' }, 'no-icons': { type: 'boolean' },
      },
      async run(args) {
        let theme: Record<string, string>
        try {
          theme = Object.fromEntries(args.texts('theme').map(pair => {
            const [axis, value] = splitPair(pair, '--theme', 'Axis=Value')
            return [axis, value.trim()]
          }))
        } catch (error) {
          console.error(readErrorMessage(error))
          return 1
        }
        json(await render(root, {
          file: args.positional(), id: args.text('id'), out: args.text('out'), theme, scale: args.number('scale'),
          width: args.number('width'), height: args.number('height'), bg: args.text('bg'), pdf: args.flag('pdf'),
          htmlOnly: args.flag('html-only'), noIcons: args.flag('no-icons'),
        }))
      },
    },
    lint: {
      description: 'validate document structure', positional: file, options: {
        strict: { type: 'boolean', description: 'also fail for layout warnings' }, limit: { ...limit, default: String(ISSUE_LIMIT) },
      },
      async run(args) {
        const { data } = await loadDocument(args.positional())
        const { errors, warnings, count } = inspectDocument(data)
        const max = args.number('limit')
        const ok = errors.length === 0 && !(args.flag('strict') && warnings.length)
        json({ ok, problems: errors.slice(0, max), problemCount: errors.length,
          warnings: warnings.slice(0, max), warningCount: warnings.length, nodes: count }, true)
        return ok ? 0 : 1
      },
    },
    doctor: {
      description: 'check portable web import, local browser and optional Pencil components',
      options: { json: { type: 'boolean', description: 'print structured results as JSON' } },
      async run(args) {
        const report = await diagnoseImport(root)
        if (args.flag('json')) json(report, true)
        else console.log(formatImportDiagnosis(report))
        return report.ok ? 0 : 1
      },
    },
    import: {
      description: 'import or append a webpage with local Chromium', positional: ['url'], options: {
        out, viewport: { type: 'string', default: '1440x900' }, wait: { type: 'integer', nonnegative: true, default: '800' },
        x: { type: 'number' }, y: { type: 'number' },
        profile: { type: 'string', description: 'Chrome profile name or directory to reuse its login state' },
        headed: { type: 'boolean', description: 'run the capture browser headed' },
      },
      async run(args) {
        json(await importPage(root, {
          url: args.positional(), out: args.text('out'), viewport: args.required('viewport'), wait: args.number('wait')!,
          x: args.number('x'), y: args.number('y'),
          profile: args.text('profile'), headless: !args.flag('headed'),
        }), true)
      },
    },
    'prepare-page-capture': {
      description: 'prepare the current-tab extension and renderer script', positional: ['directory'],
      async run(args) {
        json(await runTool(root, 'prepare_page_capture', { directory: resolve(args.positional()) }), true)
      },
    },
    'import-page-state': {
      description: 'import and verify an app state, current Electron renderer, capture, or anonymous webpage',
      options: {
        capture: { type: 'string', description: 'exported .penx-capture.json file' },
        url: { type: 'string', description: 'HTTP or HTTPS address for anonymous capture' },
        'electron-endpoint': electronEndpoint,
        'target-id': { type: 'string', description: 'renderer ID returned by list-page-states for this endpoint' },
        selector: { type: 'string', metavar: 'CSS', description: 'capture the visible region of one matching element at --url or in the Electron window' },
        viewport: { type: 'string', metavar: 'WIDTHxHEIGHT', description: 'browser viewport for --url (default 1440x900)' },
        wait: { type: 'integer', nonnegative: true, metavar: 'MS', description: 'settle time for --url, 0–30000 ms (default 800)' },
        source: { type: 'string', description: 'running app .penx-source.json file' },
        state: { type: 'string', description: 'registered UI state to open before capture' },
        'expected-text': { type: 'string', description: 'distinctive text expected in the resulting layers' }, out,
      },
      async run(args) {
        const capture = args.text('capture')
        const url = args.text('url')
        const source = args.text('source')
        const endpoint = args.text('electron-endpoint')
        if ([capture, url, source, endpoint].filter(value => value !== undefined).length !== 1) throw new UsageError('pass exactly one of --source, --capture, --url, and --electron-endpoint')
        const result = await runTool(root, 'import_page_state', {
          capture_file: capture && resolve(capture), url, expected_text: args.text('expected-text'),
          viewport: args.text('viewport'), wait: args.number('wait'), selector: args.text('selector'),
          source_file: source && resolve(source), state: args.text('state'),
          electron_endpoint: endpoint, target_id: args.text('target-id'),
          file_path: args.text('out') && resolve(args.required('out')),
        })
        json(result, true)
        return isObject(result) && result.status === 'verified' ? 0 : 1
      },
    },
    'list-page-states': {
      description: 'list states registered by a development app or its current Electron renderer windows', positional: ['source?'],
      options: { 'electron-endpoint': electronEndpoint },
      async run(args) {
        const source = args.positionals[0]
        json(await runTool(root, 'list_page_states', { source_file: source === undefined ? undefined : resolve(source), electron_endpoint: args.text('electron-endpoint') }), true)
      },
    },
    skill: {
      description: 'read the PenX workflow or search local styles', positional: ['name?'],
      options: {
        query: { type: 'string', description: 'style keywords for templates' },
        offset: { type: 'integer', nonnegative: true, description: 'nextOffset from the previous index or guide page' },
        limit: { ...limit, description: 'maximum styles in a template index page (1–50)' },
        detail: { type: 'string', metavar: '{summary,full}', description: 'level of detail for style/<id>' },
        section: { type: 'string', metavar: 'guide', description: 'read the selected style guide in pages' },
      },
      async run(args) {
        const text = await runTool(root, 'read_penx_skill', {
          name: args.positionals[0] ?? null, query: args.text('query'), offset: args.number('offset'),
          limit: args.number('limit'), detail: args.text('detail'), section: args.text('section'),
        })
        if (typeof text !== 'string') throw new Error('Invalid skill response')
        process.stdout.write(text)
      },
    },
    actor: {
      description: 'return the current Codex agent identity for live PenX calls',
      async run() { json(await currentCodexActor()) },
    },
    history: {
      description: 'list or enable local history for a saved .pen', positional: file,
      options: { track: { type: 'boolean' }, 'import-snapshot': { type: 'string', multiple: true, metavar: 'PEN' } },
      async run(args) {
        const target = await realpath(args.positional())
        await readDesign(target)
        if (args.flag('track')) await trackHistory(target)
        const snapshots = args.texts('import-snapshot')
        const history = await historyInfo(target)
        if (snapshots.length && !history.tracked) throw new Error('Enable history with --track before importing a snapshot.')
        for (const source of snapshots) {
          const { raw, modifiedNs } = await readDesign(await realpath(source))
          await recordSnapshot(target, raw, modifiedNs)
        }
        json(snapshots.length ? await historyInfo(target) : history, true)
      },
    },
    'export-assets': {
      description: 'export selected nodes as component modules, HTML/CSS or SVG', positional: file,
      options: { ...selectionOptions, 'expect-revision': expectRevision,
        format: { type: 'string', metavar: '{component,html-css,svg}', default: 'html-css' },
        framework: { type: 'string', metavar: '{vanilla,react,vue}', description: 'wrapper for --format component' } },
      async run(args) {
        const target = resolve(args.positional())
        const revision = args.text('expect-revision') ?? (await readDesign(target)).revision
        json(await runTool(root, 'export_design_assets', { file_path: target,
          node_ids: args.texts('id'), expected_revision: revision,
          output_directory: resolve(args.required('out')), format: args.text('format'), framework: args.text('framework') }), true)
      },
    },
    'review-frames': {
      description: 'review several frames in one labeled PNG and measure selected controls', positional: file,
      options: { ...selectionOptions, 'inspect-id': { ...id, multiple: true, description: 'control or text ID to measure, repeat as needed' } },
      async run(args) {
        const inspectIds = args.texts('inspect-id')
        json(await runTool(root, 'review_frames', { file_path: resolve(args.positional()), frame_ids: args.texts('id'),
          expected_revision: args.required('expect-revision'), output_path: resolve(args.required('out')),
          ...(inspectIds.length && { inspect_node_ids: inspectIds }) }), true)
      },
    },
    native: {
      description: 'export PNG, SVG, PDF, JPEG, or WEBP using the official Pen CLI', positional: file, options: {
        out, format: { type: 'string', metavar: `{${nativeFormats.join(',')}}` }, scale: { type: 'number' },
        ui: { type: 'boolean', description: 'use the Pen.app menu fallback when available' }, wait: { type: 'integer', default: '25' },
      },
      async run(args) {
        const format = args.text('format')?.toUpperCase() as typeof nativeFormats[number] | undefined
        if (format !== undefined && !nativeFormats.includes(format)) throw new UsageError(`argument --format: invalid choice: ${pythonQuote(format)}`)
        json(await nativeExport(root, {
          file: args.positional(), out: args.text('out'), format,
          scale: args.number('scale'), ui: args.flag('ui'), wait: args.number('wait'),
        }))
      },
    },
    screenshot: {
      description: 'capture a frame from the local CSS preview', positional: file,
      options: { id: requiredId, out: { ...out, required: true }, 'expect-revision': expectRevision, 'no-overwrite': { type: 'boolean' } },
      async run(args) {
        json(await screenshot(root, { file: args.positional(), id: args.required('id'), out: args.required('out'),
          expectRevision: args.text('expect-revision'), noOverwrite: args.flag('no-overwrite') }))
      },
    },
  }
}

async function main(root: string, [name, ...argv]: string[]): Promise<number> {
  const table = commands(root)
  const usage = `usage: penx [-h] {${Object.keys(table).join(',')}} …`
  if (name === '--help' || name === '-h') {
    const width = Math.max(...Object.keys(table).map(command => command.length)) + 2
    const list = Object.entries(table).map(([command, { description }]) => `  ${command.padEnd(width)}${description}`)
    console.log(`${usage}\n\nlocal .pen design file toolkit\n\ncommands:\n${list.join('\n')}\n\noptions:\n  -h, --help    show this help message and exit`)
    return 0
  }
  if (name === undefined || !Object.hasOwn(table, name)) {
    const detail = name === undefined ? 'the following arguments are required: cmd' : `argument cmd: invalid choice: ${pythonQuote(name)}`
    console.error(`${usage}\npenx: error: ${detail}`)
    return 2
  }
  const command = table[name]!
  const program = `penx ${name}`
  try {
    const args = parseCommand(program, command, argv)
    if (args === undefined) {
      console.log(commandHelp(program, command))
      return 0
    }
    return await command.run(args) ?? 0
  } catch (error) {
    if (error instanceof UsageError) return failureUsage(program, command, error)
    const message = readErrorMessage(error)
    if (message.startsWith('{"ok":false,')) {
      console.error(message)
      return 1
    }
    const failure: JsonObject = { ok: false, error: message }
    if (errorCode(error) === 'revision_conflict') failure.code = 'revision_conflict'
    console.error(JSON.stringify(failure))
    return 1
  }
}

const root = process.argv[2]
if (!root || !isAbsolute(root)) throw new Error('PenX CLI requires an absolute runtime directory')
process.exitCode = await main(root, process.argv.slice(3))
