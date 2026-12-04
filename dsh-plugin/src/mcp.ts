import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema, ContentBlockSchema, ListToolsRequestSchema, ToolSchema, type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import type { ValidateFunction } from 'ajv'
import { constants, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, isAbsolute } from 'node:path'
import type { JsonObject as ToolArguments } from './mcp-document.js'
import { createComponentPreview } from './host/component-preview'
import { closeStandaloneCanvases } from './host/index.js'
import { readTools } from './mcp-read.js'
import { runTool } from './operations.js'
import { RevisionConflict } from './design-storage'
import contract from './mcp-tools.json'
import { parseExactJson } from './design/exact-json'

const hints = new Map(Object.entries({
  prepare_page_capture: 'Use an unused output directory. Load the generated local extension in Chromium, or call the generated script in your own renderer.',
  list_page_states: 'Pass the source_file registered by the running app or the explicit loopback electron_endpoint of an Electron development app.',
  import_page_state: 'Use an unused .pen destination and distinctive visible text. For Electron, pass the endpoint and current target_id from list_page_states. For a signed-in browser tab, use the export from prepare_page_capture.',
  read_penx_skill: "Use name='templates' with query to find a local style. For style/<id> use section='guide' and the returned nextOffset to read its guide.",
  create_design: 'Choose an unused absolute .pen path in an existing writable folder.',
  inspect_design: 'Call read_nodes(file_path) to get a node ID and its containing frame.',
  resolve_selection_reference: "Pass the original message reference's file_path, revision, mode, and nodes.",
  read_nodes: 'Omit node_id to list root nodes, then pass an ID from that tree.',
  find_nodes: 'Pass name, text, type, or within. Use text for words on the board and name for a layer name or glob.',
  measure_frame: 'Call inspect_design for a saved frame ID, then retry. Pass node_ids or a smaller limit for a large frame.',
  inspect_style: 'Call inspect_design for a saved frame ID, then retry. node_id must be inside that frame.',
  get_node: 'Call read_nodes(file_path) and pass a node_id from the tree.',
  list_variables: 'Call inspect_design(file_path) to check that the file is a readable .pen document.',
  lint_design: 'Fix the reported nodes and call lint_design again. Use strict=false to review layout warnings.',
  apply_batch: 'Use the inspected revision, frame_id or document_wide, and exactly one of operations and operations_file. Dry-run to check the batch.',
  screenshot_frame: 'Call inspect_design for a saved frame ID and revision, then retry. Pass output_path only for an unused absolute .png path.',
  export_design_assets: 'Check the saved revision and node IDs. For format=component, omit output_directory for a new folder beside the board, then open previewUrl. For HTML/CSS or SVG, supply an unused absolute output directory.',
  review_frames: 'Use saved frame IDs and an unused absolute .png path. inspect_node_ids can include controls inside the requested frames.',
  open_live_canvas: 'Call inspect_design(file_path) to verify the board, or use open_board to reuse the panel.',
  live_canvas_status: 'Call live_canvas_status() without filters and use a current file and canvasId from the list.',
  call_live_canvas: 'Call live_canvas_status() for the current canvasId and revision before retrying.',
  list_boards: 'Pass an absolute path to a readable directory, or omit directory for the PenX workspace.',
  open_board: 'Call list_boards() for the saved file and penx-live-panel.live_canvas_status() for the current viewId.',
}))

function errorHint(name: string, error: string): string {
  if (error.includes('revision_conflict') || name === 'apply_batch' && error.includes('timed out')) {
    return 'Call inspect_design to get the saved revision and re-read the target before retrying. If using a panel, call live_canvas_status to compare its loaded revision.'
  }
  if (!['list_boards', 'create_design', 'screenshot_frame', 'apply_batch', 'export_design_assets', 'review_frames', 'prepare_page_capture', 'import_page_state', 'list_page_states'].includes(name) && /absolute path of the requested \.pen|No such file|ENOENT/.test(error)) {
    return 'Call list_boards() or list_boards(directory=...) and pass an existing absolute .pen path.'
  }
  if (name === 'open_board' && error.includes('最多可打开')) {
    return 'Close a tab in the target PenX panel, then retry open_board with the same view_id and file_path.'
  }
  return hints.get(name) ?? 'Call tools/list and retry with a listed tool name.'
}

function toolError(error: string, hint: string, code?: string): CallToolResult {
  const payload = { error, hint, ...(code && { code }) }
  return { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

async function loadBatchArguments(input: ToolArguments): Promise<ToolArguments> {
  const { operations_file: path, ...args } = input
  if (typeof path !== 'string' || !isAbsolute(path) || extname(path).toLowerCase() !== '.json') {
    throw new Error('operations_file requires an absolute .json file path.')
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('operations_file must be a regular file of at most 32 MiB.')
    const raw = await handle.readFile()
    if (raw.length > 32 * 1024 * 1024) throw new Error('operations_file exceeds 32 MiB.')
    let parsed: ReturnType<typeof parseExactJson>
    try { parsed = parseExactJson(new TextDecoder('utf-8', { fatal: true }).decode(raw)) }
    catch { throw new Error('operations_file must contain a valid UTF-8 JSON array.') }
    if (parsed.hasDuplicateKeys || parsed.hasPreciseNumbers) throw new Error('operations_file has duplicate keys or numbers outside JSON number precision. Use unique keys and encode exact external identifiers as strings.')
    return { ...args, operations: parsed.data, result_limit: args.result_limit ?? 25 }
  } finally {
    await handle.close()
  }
}

function toolResult(name: string, value: unknown): CallToolResult {
  if (name === 'read_penx_skill' && typeof value === 'string') {
    return { isError: false, content: [{ type: 'text', text: value }], structuredContent: { result: value } }
  }
  if ((name === 'screenshot_frame' || name === 'call_live_canvas') && Array.isArray(value)) {
    return { isError: false, content: ContentBlockSchema.array().parse(value) }
  }
  // A saved screenshot has no inline image and no declared output schema, so return it as text only.
  if (name === 'screenshot_frame') {
    return { isError: false, content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid result from PenX')
  }
  const compact = name === 'find_nodes' || name === 'measure_frame' || name === 'inspect_style'
  const text = JSON.stringify(value, null, compact ? undefined : 2)
  return { isError: false, content: [{ type: 'text', text }], structuredContent: value as ToolArguments }
}

const runtime = process.argv[2]
if (!runtime || !isAbsolute(runtime)) throw new Error('PenX MCP requires an absolute runtime directory')
const componentPreview = createComponentPreview()
const dispatch = (name: string, args: ToolArguments, meta?: ToolArguments, signal?: AbortSignal) =>
  runTool(runtime, name, args, meta, signal, componentPreview.prepare)
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const server = new Server({ name: 'penx-local', version }, {
  capabilities: { tools: {} }, instructions: contract.instructions,
})
const tools = ToolSchema.array().parse(contract.tools)
const toolProperties = new Map(tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]))
const loadFromBundle = createRequire(import.meta.url)
const native = new Map(Object.entries(readTools))

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const { name } = params
  const properties = toolProperties.get(name)
  if (!properties) return toolError(`Unknown tool: ${name}`, errorHint(name, ''))
  const validators = loadFromBundle('./mcp-validators.cjs') as Record<string, ValidateFunction<ToolArguments>>
  const validate = validators[name]!
  let input = params.arguments ?? {}
  function invalidArguments() {
    const details = validate.errors?.map(error => error.keyword === 'additionalProperties'
      ? `unknown argument ${JSON.stringify(error.params.additionalProperty)}` : `data${error.instancePath} ${error.message}`).join(', ')
    return toolError(`Invalid arguments for ${name}: ${details}`,
      "Call tools/list and correct the arguments against this tool's inputSchema.")
  }
  if (!validate(input)) return invalidArguments()
  try {
    if (name === 'apply_batch' && Object.hasOwn(input, 'operations_file')) {
      input = await loadBatchArguments(input)
      if (!validate(input)) return invalidArguments()
    }
    const args = Object.fromEntries(properties.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]))
    const handle = native.get(name)
    const value = handle ? await handle(args, dispatch) : await dispatch(name, args, params._meta, signal)
    return toolResult(name, value)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const cause = error instanceof Error ? error.cause : undefined
    const code = error instanceof RevisionConflict ? error.code : cause instanceof RevisionConflict ? cause.code : undefined
    return toolError(`Error executing tool ${name}: ${message}`, errorHint(name, code ?? message), code)
  }
})

function shutdown() {
  void Promise.all([server.close(), closeStandaloneCanvases(), componentPreview.close()]).catch(error => console.error(error))
}
process.stdin.once('end', shutdown)
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
await server.connect(new StdioServerTransport())
