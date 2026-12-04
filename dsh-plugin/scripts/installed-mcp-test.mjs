import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'

const [launcher, board, mode = 'candidate'] = process.argv.slice(2)
const client = new Client({ name: 'penx-installed-test', version: '1.0.0' })
const transport = new StdioClientTransport({ command: process.execPath, args: [launcher, 'mcp'], env: process.env, stderr: 'inherit' })
try {
  await client.connect(transport)
  const { tools } = await client.listTools()
  // This script runs against both the previous release and the candidate.
  const [major, minor, patch] = client.getServerVersion().version.split('.').map(Number)
  const hasPageState = major > 0 || minor > 4 || minor === 4 && patch >= 11
  if (hasPageState) {
    assert.ok(tools.some(tool => tool.name === 'prepare_page_capture'))
    assert.ok(tools.some(tool => tool.name === 'list_page_states'))
    const invalid = await client.callTool({ name: 'import_page_state', arguments: {} })
    assert.equal(invalid.isError, true)
  }
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(Boolean(result.isError), false, JSON.stringify(result.content))
    return result
  }

  const guide = (await call('read_penx_skill')).content[0].text
  assert.match(guide, /PenX local workflow/)
  assert.doesNotMatch(guide, /\/Users\//)
  const listed = await call('read_penx_skill', { name: null })
  assert.equal(JSON.parse(listed.content[0].text).workflow, 'penx skill local')

  const { rootId, revision } = (await call('create_design', {
    file_path: board, name: 'First frame', width: 128, height: 96,
  })).structuredContent
  const batch = {
    file_path: board, frame_id: rootId, expected_revision: revision, operations: [
      { op: 'update', id: rootId, set: { name: 'Changed on disk', layout: 'none', fill: '#ffffff' } },
      { op: 'add', parent: rootId, node: {
        type: 'icon', name: 'Plus', icon: 'plus', library: 'lucide', x: 12, y: 12, width: 48, height: 48, fill: '#d91927',
      } },
    ],
  }
  if (mode === 'candidate') {
    const workflow = JSON.parse(guide)
    assert.equal(workflow.id, 'local')
    assert.ok(guide.length < workflow.total, 'default workflow is a concise index')
    for (const [name, title] of [['export_design_assets', 'Export design code and assets'], ['review_frames', 'Review states and match host controls']]) {
      assert.ok(tools.some(tool => tool.name === name))
      const section = workflow.sections.find(section => section.title === title)
      assert.ok(section?.read, `${title} provides a workflow read request`)
      const page = JSON.parse((await call('read_penx_skill', section.read)).content[0].text)
      assert.equal(page.offset, section.offset)
      assert.ok(page.guide.slice(0, section.length).includes(name))
    }
    for (const tool of tools) {
      if (tool.annotations?.readOnlyHint !== true) {
        assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must reject unknown arguments`)
      }
      const [parameter] = Object.keys(tool.inputSchema.properties)
      // Inspect the protocol error before the client's success-output validator runs.
      const params = { name: tool.name, arguments: { [parameter]: { invalid: true } } }
      const invalid = await client.request({ method: 'tools/call', params }, CallToolResultSchema)
      assert.equal(invalid.isError, true)
      assert.ok(invalid.structuredContent.error.startsWith(`Invalid arguments for ${tool.name}:`))
    }
    const before = readFileSync(board)
    const typo = await client.callTool({ name: 'apply_batch', arguments: { ...batch, dryRun: true } })
    assert.equal(typo.isError, true)
    assert.match(typo.structuredContent.error, /dryRun/)
    assert.deepEqual(readFileSync(board), before)
    const generated = board + '.operations.json'
    const { operations, ...scope } = batch
    writeFileSync(generated, JSON.stringify(operations), { flag: 'wx' })
    const fileArgs = { ...scope, dry_run: true, operations_file: generated, result_limit: 1 }
    const fromFile = (await call('apply_batch', fileArgs)).structuredContent
    assert.equal(fromFile.resultCount, operations.length)
    assert.equal(fromFile.results.length, 1)
    for (const args of [{ ...fileArgs, operations }, { ...fileArgs, operations_file: board }, scope]) {
      assert.equal((await client.callTool({ name: 'apply_batch', arguments: args })).isError, true)
    }
    writeFileSync(generated, '[{"op":"add","node":{"type":"frame"}}]')
    assert.equal((await client.callTool({ name: 'apply_batch', arguments: { ...fileArgs, dry_run: false } })).isError, true)
    assert.deepEqual(readFileSync(board), before)
    const preview = (await call('apply_batch', { ...batch, dry_run: true })).structuredContent
    assert.equal(preview.diskState, 'dry_run')
    assert.equal(preview.applied, 0)
    assert.equal(preview.revision, revision)
    assert.deepEqual(readFileSync(board), before)
  }
  const edited = (await call('apply_batch', { ...batch, dry_run: false })).structuredContent
  if (mode === 'candidate') {
    assert.equal(edited.diskState, 'saved')
    assert.equal(edited.applied, batch.operations.length)
    assert.equal((await client.callTool({ name: 'apply_batch', arguments: batch })).structuredContent.code, 'revision_conflict')
    console.log('MCP rejected dryRun, preserved bytes during dry_run, and committed the explicit save')
  }
  assert.notEqual(edited.revision, revision)
  const saved = (await call('inspect_design', { file_path: board, frame_id: rootId })).structuredContent
  assert.equal(saved.revision, edited.revision)
  assert.equal(saved.frame.name, 'Changed on disk')
  assert.equal(JSON.parse(readFileSync(board, 'utf8')).children[0].name, 'Changed on disk')
  const node = (await call('get_node', { file_path: board, node_id: rootId })).structuredContent
  assert.equal(node.name, 'Changed on disk')
  const selection = (await call('resolve_selection_reference', {
    file_path: board, revision: saved.revision, mode: 'saved',
    nodes: [{ id: rootId, name: node.name, type: 'frame' }],
  })).structuredContent
  assert.equal(selection.file, board)
  assert.equal(selection.status, 'same')
  assert.equal(selection.nodes[0].frame.id, rootId)
  const preview = await call('screenshot_frame', { file_path: board, frame_id: rootId, expected_revision: saved.revision })
  const picture = preview.content.find(block => block.type === 'image')
  assert.ok(picture)
  const png = PNG.sync.read(Buffer.from(picture.data, 'base64'))
  assert.deepEqual([png.width, png.height], [128, 96])
  const rgb = (x, y) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)]
  assert.deepEqual(rgb(36, 36), [217, 25, 39])
  assert.deepEqual(rgb(24, 24), [255, 255, 255])
  if (mode === 'candidate') {
    const pageBoard = board + '.paged.pen'
    const { rootId: frame, pageId, revision: savedRevision } = (await call('create_design', {
      file_path: pageBoard, name: 'Header', page_name: 'Components', width: 120, height: 32,
    })).structuredContent
    assert.ok(pageId && frame !== pageId)
    assert.equal((await call('inspect_design', { file_path: pageBoard })).structuredContent.frame.id, frame)
    const options = { file_path: pageBoard, expected_revision: savedRevision }
    const report = (await call('review_frames', { ...options, frame_ids: [frame], output_path: pageBoard + '.png' })).structuredContent
    assert.ok(existsSync(report.out))
    assert.equal(report.frames[0].status, 'rendered')
    const assets = (await call('export_design_assets', { ...options, node_ids: [frame], output_directory: pageBoard + '.export' })).structuredContent
    assert.equal(assets.ok, true)
    assert.ok(existsSync(pageBoard + '.export/manifest.json'))
  }
  console.log(`MCP stdio listed ${tools.length} tools, saved revision ${saved.revision}, and decoded a 128×96 PNG with a Lucide icon`)
} finally {
  await client.close()
}
