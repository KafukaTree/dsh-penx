import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { PNG } from 'pngjs'

const plugin = dirname(import.meta.dirname), runtime = dirname(plugin)
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'penx-import-svg-paints-')))
after(() => rm(scratch, { recursive: true, force: true }))
const entry = join(scratch, 'entry.mjs')
await symlink(join(plugin, 'node_modules'), join(scratch, 'node_modules'), 'junction')
await build({ stdin: { resolveDir: plugin, contents: `
  export { importPageState } from './src/import/page-state';
  export { importPage } from './src/import';
  export { exportDesignAssets } from './src/render/export-assets';
  export { findChrome } from './src/render/browser';
` }, outfile: entry, bundle: true, packages: 'external', platform: 'node', target: 'node22', format: 'esm' })
const { importPageState, importPage, exportDesignAssets, findChrome } = await import(pathToFileURL(entry))
const browser = await findChrome()

test('imported SVG remains editable or displays a PNG natively and exports the verified original', { skip: !browser && 'requires local Chromium' }, async () => {
  const svg = contents => `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">${contents}</svg>`
  const gradient = svg('<defs><linearGradient id="shade"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs><rect width="20" height="20" fill="url(#shade)"/>')
  const paths = svg('<path d="M2 2H18V18Z" fill="#124"/>')
  const server = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Art test</title><main id="art"><h1>Artwork preview</h1>${paths}${gradient}</main>`))
  const original = process.env.PENX_IMPORT_APP_PATH
  process.env.PENX_IMPORT_APP_PATH = join(scratch, 'absent-pencil-app')
  const out = join(scratch, 'captured.pen')
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/`
    const result = await importPageState(runtime, { url, out, viewport: '320x200', wait: 0, selector: '#art', expectedText: 'Artwork preview' })
    assert.equal(result.status, 'verified', JSON.stringify(result))
    assert.equal(result.verification.svgVectorized, 1)
    assert.equal(result.verification.svgRasterPreviews, 1)
    assert.equal(result.verification.assetsChecked, 1)
    assert.equal(result.verification.assetsDecoded, 2)
    const names = await readdir(result.assetDirectory)
    const preview = names.find(name => name.endsWith('.png')), source = names.find(name => name.endsWith('.svg'))
    assert.equal(names.length, 2)
    const board = await readFile(out, 'utf8')
    assert.ok(board.includes(`"url":"${basename(result.assetDirectory)}/${preview}"`))
    assert.ok(board.includes('"type":"path"'))
    const pixel = PNG.sync.read(await readFile(join(result.assetDirectory, preview)))
    assert.deepEqual([pixel.width, pixel.height], [60, 60])
    assert.ok(pixel.data[0] > 220 && pixel.data[(pixel.width - 1) * 4 + 2] > 220)

    async function exportedResource(directory, expectedMime) {
      const selected = await exportDesignAssets(runtime, { file_path: out, expected_revision: result.revision, node_ids: [result.rootId], format: 'component', output_directory: join(scratch, directory) })
      const manifest = JSON.parse(await readFile(selected.manifest, 'utf8'))
      const asset = manifest.resources.find(resource => resource.uses.some(use => use.kind === 'image'))
      assert.equal(asset?.mime, expectedMime)
      return readFile(join(selected.outputDirectory, asset.path))
    }
    const sourcePath = join(result.assetDirectory, source), previewPath = join(result.assetDirectory, preview)
    const savedSvg = await readFile(sourcePath), savedPng = await readFile(previewPath)
    assert.deepEqual(await exportedResource('untouched', 'image/svg+xml'), savedSvg)
    await writeFile(sourcePath, paths)
    assert.deepEqual(await exportedResource('edited-source', 'image/png'), savedPng)
    await unlink(sourcePath)
    assert.deepEqual(await exportedResource('missing-source', 'image/png'), savedPng)
    await writeFile(sourcePath, savedSvg)
    pixel.data.fill(255)
    const white = PNG.sync.write(pixel)
    await writeFile(previewPath, white)
    assert.deepEqual(await exportedResource('edited-preview', 'image/png'), white)

    const classic = await importPage(runtime, { url, out: join(scratch, 'classic.pen'), viewport: '320x200', wait: 0 })
    assert.equal(classic.converter, 'portable-dom')
    assert.equal(classic.warnings, 0)
    const stored = await readFile(classic.out, 'utf8')
    assert.match(stored, /"url":"penx-assets-[\da-f-]+\/image-\d+\.svg\.[\da-f]{64}\.[\da-f]{64}\.png"/u)
  } finally {
    if (original === undefined) delete process.env.PENX_IMPORT_APP_PATH
    else process.env.PENX_IMPORT_APP_PATH = original
    await new Promise(resolve => server.close(resolve))
  }
})
