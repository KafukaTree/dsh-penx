import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { parseFragment, serializeOuter } from 'parse5'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'penx-native-html-test-'))
const originalCli = process.env.PENX_PEN_CLI
const originalMode = process.env.PENX_NATIVE_HTML_FIXTURE
const projection = join(temp, 'test selection.pen')
const scratch = join(temp, 'scratch')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kM0EAAAAASUVORK5CYII=', 'base64')
const image = `assets/${createHash('sha256').update(png).digest('hex')}.png`
const inset = { type: 'shadow', shadowType: 'inner', offset: { x: 0, y: 0 }, blur: 0, spread: 0.5, color: '#24242433' }
const outer = { type: 'shadow', shadowType: 'outer', offset: { x: 1, y: 2 }, blur: 3, color: '#00000044' }
const frame = { type: 'frame', id: 'px1', name: 'Duplicate', layout: 'none', width: 120, height: 48, x: 100, y: 55,
  effect: [inset, outer], children: [
  { type: 'text', id: 'px2', name: 'Text', content: 'A & B', fontFamily: 'Inter', fontSize: 12, fill: '#234567', x: 4, y: 2 },
  { type: 'rectangle', id: 'px3', width: 16, height: 14, x: 24, y: 18, fill: { type: 'image', url: image, mode: 'cover' } },
  { type: 'path', id: 'px4', width: 16, height: 16, x: 53, y: 17, geometry: 'M0 0 L16 0 L0 16 Z', fill: '#F03322' },
  { type: 'text', id: 'px6', content: 'abcd', fontFamily: 'ui-monospace', fontSize: 12, x: 4, y: 34 },
] }
const sibling = { type: 'rectangle', id: 'px5', name: 'Duplicate', x: 32, y: 40, width: 20, height: 20, fill: '#3388EE' }
const board = { version: '2.25', children: [frame, sibling] }
const layers = [
  { id: 'px1', key: 'selection-1', nodeIds: new Map([['px1', 'My frame'], ['px2', 'px1'], ['px3', 'Photo'], ['px4', 'instance/shape'], ['px6', 'Mono']]) },
  { id: 'px5', key: 'selection-2', nodeIds: new Map([['px5', 'Other']]) },
]
const head = '<meta charset="UTF-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter%3Awght%40100..900&amp;display=swap"><style>*, ::before, ::after { box-sizing: border-box; } body { margin: 0; }</style>'
const photo = `<div data-pencil-id="px3" style="background-image: url('${image}'); width: 16px"></div>`
const body = `<div style="position:relative"><div data-pencil-id="px5" data-pencil-name="Duplicate" style="position: absolute; left: 1px; top: 2px; width: 20px"></div>
  <div data-pencil-name="Duplicate" data-pencil-id="px1" style="width: 120px; height: 48px; position: absolute; left: 100px; top: 55px; box-shadow: 1px 2px 3px rgba(0, 0, 0, 0.4), 0 2px 1px #333">
  <div data-pencil-id="px2" style='font-family: "Inter", sans-serif; left: 4px; top: 2px'>A &amp; B</div>${photo}
  <svg data-pencil-id="px4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" style="width: 16px; height: 16px; position: absolute; left: 53px; top: 17px"><path d="M0 0 L16 0 L0 16 Z" fill="#F03322" /></svg>
  <div data-pencil-id="px6" style='font-family: "ui-monospace", sans-serif; font-size: 12px'>abcd</div>
  </div></div>`

function checkSelections(result) {
  assert.equal(result.size, 2)
  const first = result.get('selection-1'), second = result.get('selection-2')
  const root = parseFragment(first.body).childNodes[0]
  assert.equal(root.attrs.find(a => a.name === 'data-pen-node-id')?.value, 'My frame')
  const style = root.attrs.find(a => a.name === 'style')?.value
  for (const declaration of ['width: 120px', 'height: 48px', 'position: relative', 'left: 0px', 'top: 0px']) assert.ok(style.includes(declaration))
  assert.doesNotMatch(style, /left: 100px|top: 55px/)
  assert.match(style, /box-shadow: inset 0px 0px 0px 0\.5px #24242433(?:,|;|$)/u)
  assert.match(first.body, /font-family: ui-monospace, monospace[;"]/u)
  assert.match(first.body, /A &amp; B/)
  assert.match(first.body, /data-pen-node-id="px1"/)
  assert.match(first.body, /data-pen-node-id="instance\/shape"/)
  assert.match(first.body, /data-pencil-name="Duplicate"/)
  assert.ok(first.body.includes(image))
  assert.match(first.body, /left: 53px/)
  assert.doesNotMatch(first.body, /data-pencil-id=|data-pen-node-id="Other"|googleapis/)
  assert.match(first.css, /\[data-pen-root\]/)
  assert.doesNotMatch(first.css, /(?:^|\})\s*(?:body|\*)\s*[,{]/)
  assert.ok(first.warnings.some(w => w.includes('Inter')) || first.fonts.includes('Inter'))
  assert.deepEqual(second.warnings, [])
  assert.match(second.body, /data-pen-node-id="Other"/)
  assert.doesNotMatch(second.body, /data-pen-node-id="My frame"/)
  assert.deepEqual(first.vectors.map(v => v.nodeId), ['instance/shape'])
  assert.match(first.vectors[0].svg, /<path\s+d=/)
  assert.doesNotMatch(first.vectors[0].svg, /left:|position: absolute|data-pen-/)
  assert.equal(serializeOuter(root), first.body)
}

try {
  await mkdir(join(temp, 'assets'))
  await mkdir(scratch)
  await writeFile(join(temp, image), png)
  await writeFile(projection, JSON.stringify(board))
  await writeFile(join(scratch, 'layers.html'), 'unrelated file')
  const out = join(temp, 'adapter.mjs')
  await build({ absWorkingDir: plugin, entryPoints: ['src/render/native-html.ts'], outfile: out, bundle: true, format: 'esm', platform: 'node', target: 'node22' })
  const { nativeHtmlFragments } = await import(pathToFileURL(out).href)
  const fake = join(temp, 'mock pen cli.mjs')
  await writeFile(fake, `#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
let commands = ''
for await (const chunk of process.stdin) commands += chunk
const [execute, exit] = commands.trimEnd().split('\\n')
const { input } = JSON.parse(execute.slice(8, -1))
const [ids, format, output, options] = JSON.parse('[' + input.slice(7, -1) + ']')
assert.ok(ids.length && ids.every(id => typeof id === 'string'))
assert.equal(format, 'html-css')
assert.equal(options.includeLayerIds, true)
assert.equal(exit, 'exit()')
assert.equal(process.argv[2], 'interactive')
assert.equal(dirname(output), dirname(process.argv[6]))
const mode = process.env.PENX_NATIVE_HTML_FIXTURE
if (mode === 'wait') await new Promise(resolve => setTimeout(resolve, 30000))
if (mode !== 'missing') await writeFile(output, await readFile(join(dirname(process.argv[4]), 'fixture.html')))
`, { mode: 0o700 })
  process.env.PENX_PEN_CLI = fake
  process.env.PENX_NATIVE_HTML_FIXTURE = 'normal'
  const fixture = (content, styles = head) => writeFile(join(temp, 'fixture.html'), `<!doctype html><html><head>${styles}</head><body>${content}</body></html>`)
  await fixture(body)
  const { fragments: normal, fontLinks, families } = await nativeHtmlFragments(projection, layers, scratch)
  checkSelections(normal)
  assert.deepEqual(families, ['Inter'])
  assert.equal(fontLinks.length, 1)
  assert.match(normal.get('selection-1').body, /rgba\(0, 0, 0, 0\.4\), 0 2px 1px #333/u)
  await fixture(body.replace('box-shadow: 1px', 'box-shadow: inset 0 0 0 #f00, 1px'))
  const { fragments: corrected } = await nativeHtmlFragments(projection, layers, scratch)
  assert.doesNotMatch(corrected.get('selection-1').body, /inset 0 0 0 #f00/u)
  await fixture(body)
  const { fragments: overlapping } = await nativeHtmlFragments(projection, [...layers, { id: 'px2', key: 'text' }], scratch)
  assert.match(overlapping.get('text').body, /data-pen-node-id="px2"/)
  assert.doesNotMatch(overlapping.get('text').body, /left: 4px/)

  async function checkUnavailable(content, expected) {
    await fixture(content)
    const reasons = []
    const { fragments: result } = await nativeHtmlFragments(projection, layers.map(layer => ({ ...layer, onUnavailable: reason => reasons.push(reason) })), scratch)
    assert.deepEqual([...result.keys()], ['selection-2'])
    assert.match(reasons.join(' '), expected)
  }
  await checkUnavailable(body.replace(photo, ''), /omitted layer Photo/)
  await checkUnavailable(body.replace(photo, '<div data-pencil-id="px3"></div>'), /omitted an image/)
  const sharedImage = structuredClone(board)
  sharedImage.children[0].fill = frame.children[1].fill
  await writeFile(projection, JSON.stringify(sharedImage))
  await checkUnavailable(body, /omitted an image used by layer My frame/)
  await writeFile(projection, JSON.stringify(board))
  await checkUnavailable(body.replace('data-pencil-id="px2"', 'data-pencil-id="px3"'), /duplicate layer ID/)
  await checkUnavailable(body.replace('data-pencil-id="px1"', 'data-pencil-id="absent"'), /unique HTML element/)
  await checkUnavailable(body.replace('data-pencil-id="px2"', 'data-pencil-id="px2" onclick=""'), /Unsupported attribute/)
  await checkUnavailable(body.replace(image, 'https://example.invalid/swatch.png'), /Unsupported CSS value|Unsupported CSS function/)
  await checkUnavailable(body.replace(`url('${image}')`, 'image-set("poster.png" 1x)'), /Unsupported CSS/)
  await checkUnavailable(body.replace(image, `assets/${'0'.repeat(64)}.png`), /staged assets/)
  await fixture(body, head.replace('body { margin: 0; }', '.group { color: red; }'))
  await assert.rejects(nativeHtmlFragments(projection, layers, scratch), /stylesheet/)
  const link = join(temp, 'assets', '0'.repeat(64) + '.png')
  await symlink(join(temp, image), link)
  await assert.rejects(nativeHtmlFragments(projection, layers, scratch), /regular files/)
  await unlink(link)

  process.env.PENX_NATIVE_HTML_FIXTURE = 'missing'
  await assert.rejects(nativeHtmlFragments(projection, layers, scratch), /did not produce a fresh HTML file/)
  await assert.rejects(nativeHtmlFragments(projection, layers, scratch, AbortSignal.abort()), { name: 'AbortError' })
  process.env.PENX_NATIVE_HTML_FIXTURE = 'wait'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 300)
  try {
    await assert.rejects(nativeHtmlFragments(projection, layers, scratch, controller.signal), { name: 'AbortError' })
  } finally { clearTimeout(timer) }
  assert.deepEqual(await readdir(scratch), ['layers.html'])
  assert.equal(await readFile(join(scratch, 'layers.html'), 'utf8'), 'unrelated file')
  assert.equal(await readFile(projection, 'utf8'), JSON.stringify(board))
  console.log('PASS native HTML mapping, local images, SVG, CSS, error isolation, fresh output and cancellation')

  if (process.argv.includes('--real')) {
    if (originalCli) process.env.PENX_PEN_CLI = originalCli
    else delete process.env.PENX_PEN_CLI
    const real = await nativeHtmlFragments(projection, layers, scratch)
    checkSelections(real)
    assert.match(real.get('selection-1').body, /filter: drop-shadow\(1px 2px [\d.]+px #00000044\)/u)
    console.log('PASS installed Pen offline interactive export of two same-name layers, an image and a vector')
  }
} finally {
  if (originalCli === undefined) delete process.env.PENX_PEN_CLI
  else process.env.PENX_PEN_CLI = originalCli
  if (originalMode === undefined) delete process.env.PENX_NATIVE_HTML_FIXTURE
  else process.env.PENX_NATIVE_HTML_FIXTURE = originalMode
  await rm(temp, { recursive: true, force: true })
}
