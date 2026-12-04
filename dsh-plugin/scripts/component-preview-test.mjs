import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright-core'
import { findBrowser } from './runtime-paths.mjs'

const plugin = dirname(import.meta.dirname)
const packageRoot = process.argv[2] ? resolve(process.argv[2]) : plugin
const sourceRuntime = process.argv[3] ? resolve(process.argv[3]) : dirname(plugin)
const launcher = join(packageRoot, 'scripts', 'penx-launcher.mjs')
const runtime = await access(join(packageRoot, 'runtime', 'manifest.json')).then(() => join(packageRoot, 'runtime'), () => sourceRuntime)
const browserPath = await findBrowser()
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU98AAAAASUVORK5CYII=', 'base64')
const fixture = { version: '2.25', children: [{ type: 'frame', id: 'frame', name: 'Preview fixture', layout: 'none', width: 160, height: 80, children: [
  { type: 'path', id: 'vector', width: 12, height: 12, geometry: 'M0 0L12 6L0 12Z', fill: '#225599' },
  { type: 'rectangle', id: 'photo', width: 32, height: 32, y: 32, fill: { type: 'image', url: './source.png' } },
  { type: 'text', id: 'label', x: 22, content: 'Saved component preview', fontSize: 14, fill: '#171717' },
] }] }

async function connection(entry, folder, callback) {
  const client = new Client({ name: 'penx-component-preview-test', version: '1.0.0' })
  const errors = []
  client.onerror = error => errors.push(error)
  await client.connect(new StdioClientTransport({ command: process.execPath, args: entry, stderr: 'pipe', env: {
    ...process.env, PENX_WORKSPACE_STATE_DIR: join(folder, 'workspace'), PENX_PEN_CLI: join(folder, 'missing-pen'),
  } }))
  try {
    const exportTool = args => client.callTool({ name: 'export_design_assets', arguments: args })
    const exported = await callback(exportTool)
    assert.deepEqual(errors, [], 'stdout is reserved for MCP messages')
    return exported
  } finally {
    await client.close()
  }
}

async function setup(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'penx-mcp-component-')))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const board = join(folder, 'Board with spaces.pen')
  const contents = JSON.stringify(fixture)
  await writeFile(board, contents)
  await writeFile(join(folder, 'source.png'), png)
  return { folder, args: { file_path: board, expected_revision: createHash('sha256').update(contents).digest('hex'), node_ids: ['frame'], format: 'component' } }
}

function success(reply) {
  assert.ok(!reply.isError, JSON.stringify(reply.content))
  return reply.structuredContent
}

async function verifyPreview(result) {
  assert.equal(result.preview, join(result.outputDirectory, 'preview.html'))
  const url = new URL(result.previewUrl)
  assert.equal(url.protocol, 'http:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/v1\/export\/[a-f\d-]{36}\/preview\.html$/u)
  const page = await fetch(url)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /^text\/html/u)
  assert.equal(await page.text(), await readFile(result.preview, 'utf8'))

  const node = result.nodes[0]
  for (const [file, type] of [[node.path, /^text\/javascript/u], [node.css, /^text\/css/u]]) {
    const response = await fetch(new URL(basename(file), url))
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), type)
    assert.equal(await response.text(), await readFile(file, 'utf8'))
  }
  const { resources } = JSON.parse(await readFile(result.manifest, 'utf8'))
  const asset = resources.find(entry => entry.path.endsWith('.png')).path
  const response = await fetch(new URL(asset, url))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
  return url
}

test('DSH stdio entry allocates and serves isolated component exports', async t => {
  const { folder, args } = await setup(t)
  const boardName = 'Board with spaces.components'
  const occupied = join(folder, boardName)
  await mkdir(occupied)
  await writeFile(join(occupied, 'marker.txt'), 'keep this directory')

  const urls = await connection([join(packageRoot, 'lib', 'mcp.js'), runtime], folder, async exportTool => {
    const stale = await exportTool({ ...args, expected_revision: '0'.repeat(64) })
    assert.equal(stale.structuredContent.code, 'revision_conflict')
    assert.deepEqual((await readdir(folder)).filter(name => name.startsWith(boardName)), [boardName])

    const [first, second] = (await Promise.all([exportTool(args), exportTool(args)])).map(success)
    assert.deepEqual([first.outputDirectory, second.outputDirectory].sort(), [join(folder, `${boardName} 2`), join(folder, `${boardName} 3`)])
    assert.equal(await readFile(join(occupied, 'marker.txt'), 'utf8'), 'keep this directory')
    const explicitPath = join(folder, 'custom', '显式组件 café')
    const explicit = success(await exportTool({ ...args, output_directory: explicitPath, framework: 'react' }))
    assert.equal(explicit.outputDirectory, explicitPath)
    assert.equal((await exportTool({ ...args, output_directory: explicit.outputDirectory })).isError, true)
    const [firstUrl, secondUrl, explicitUrl] = await Promise.all([first, second, explicit].map(verifyPreview))
    assert.equal(firstUrl.origin, explicitUrl.origin)
    assert.notEqual(firstUrl.pathname, secondUrl.pathname)

    const head = await fetch(firstUrl, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    assert.equal((await fetch(firstUrl, { method: 'POST' })).status, 405)
    assert.equal((await fetch(new URL('/v1/home', firstUrl))).status, 404)
    assert.equal((await fetch(new URL('missing/../%2e%2e%2fsource.png', firstUrl))).status, 404)
    assert.equal((await fetch(new URL('../00000000-0000-0000-0000-000000000000/preview.html', firstUrl))).status, 404)
    assert.equal(await new Promise((done, reject) => {
      request(firstUrl, { headers: { Host: 'dns-rebinding.invalid' } }, response => { response.resume(); done(response.statusCode) }).on('error', reject).end()
    }), 403)
    await writeFile(join(first.outputDirectory, 'unrelated.txt'), 'not exported')
    assert.equal((await fetch(new URL('unrelated.txt', firstUrl))).status, 404)

    if (browserPath) {
      const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] })
      try {
        const page = await browser.newPage()
        await page.goto(explicitUrl.href)
        await page.getByText('Saved component preview', { exact: true }).waitFor({ timeout: 10_000 })
      } finally { await browser.close() }
    } else t.diagnostic('Chromium not installed, checked preview and artifact HTTP responses without mounting.')

    const original = first.nodes[0].path
    await rename(original, `${original}.old`)
    if (process.platform === 'win32') await writeFile(original, await readFile(`${original}.old`))
    else await symlink(`${original}.old`, original)
    assert.equal((await fetch(new URL(basename(original), firstUrl))).status, 404)
    assert.equal((await fetch(new URL(basename(second.nodes[0].path), secondUrl))).status, 200)

    for (const format of ['html-css', 'svg', undefined]) {
      const alternate = { ...args, node_ids: ['vector'] }
      if (format) alternate.format = format
      else delete alternate.format
      assert.equal((await exportTool(alternate)).isError, true)
      const output = join(folder, `bundle-${format ?? 'default'}`)
      const result = success(await exportTool({ ...alternate, output_directory: output }))
      assert.equal(result.outputDirectory, output)
      assert.equal(result.previewUrl, undefined)
    }
    const longPath = join(folder, `${'部'.repeat(process.platform === 'win32' ? 36 : 83)}.pen`)
    await writeFile(longPath, await readFile(args.file_path))
    const long = success(await exportTool({ ...args, file_path: longPath }))
    assert.match(basename(long.outputDirectory), /^部+\.components$/u)
    assert.ok(Buffer.byteLength(basename(long.outputDirectory)) <= 255)
    assert.equal((await fetch(long.previewUrl)).status, 200)
    return [firstUrl, secondUrl, explicitUrl]
  })
  await Promise.all(urls.map(url => assert.rejects(fetch(url, { signal: AbortSignal.timeout(3_000) }))))
  assert.equal((await readdir(folder)).some(name => name.startsWith('.penx-assets-')), false)
})

test('standalone launcher serves component bundle until stdio closes', async t => {
  const { folder, args } = await setup(t)
  const url = await connection([launcher, 'mcp'], folder, async exportTool => verifyPreview(success(await exportTool(args))))
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(3_000) }))
  await access(join(folder, 'Board with spaces.components', 'preview.html'))
})
