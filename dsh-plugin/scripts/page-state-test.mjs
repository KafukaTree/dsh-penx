import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { PNG } from 'pngjs'
import { findBrowser } from './runtime-paths.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'penx-page-state-test-'))
const src = fileURLToPath(new URL('../src/import/page-state.ts', import.meta.url))
const rect = { x: 0, y: 0, w: 300, h: 160 }
const url = 'https://example.invalid/review'
const image = 'https://penx-assets.invalid/test.png'
const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const node = (tag, fields) => ({ tag, style: {}, children: [], rect, ...fields })
let componentScript
function capture() {
  return { format: 'penx-page-capture', version: 1, url, title: 'Review', warnings: [], payload: { version: 1, fonts: [],
    images: [{ url: image, base64: validPng, contentType: 'image/png' }],
    snapshot: { url, scope: 'viewport', textVisibility: 'hit-test-v1', viewport: { w: 300, h: 160 }, dpr: 1, root: node('body', {
      style: { backgroundColor: 'rgb(255,255,255)' }, children: [node('h1', { text: 'Review build 81', foreground: true, isTextLeaf: true,
        style: { fontSize: '24px', color: 'rgb(0,0,0)', fontFamily: 'Arial' } }), node('img', { imageSrc: image, rect: { x: 30, y: 90, w: 40, h: 40 } })],
    }) } } }
}
const server = createServer((request, response) => {
  if (request.url === '/private') { response.writeHead(302, { Location: '/login' }).end(); return }
  if (request.url === '/denied') { response.writeHead(401).end(); return }
  if (request.url === '/asset.png') { response.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from(validPng, 'base64')); return }
  if (request.url === '/component.js') { response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(componentScript); return }
  response.setHeader('content-type', 'text/html')
  if (request.url === '/component') {
    response.end(`<!doctype html><title>Component preview</title><style>body{margin:0;font:16px Arial}#preview{margin-top:1000px}
      #card{box-sizing:border-box;width:260px;height:120px;margin-left:40px;padding:10px;background:#edf6ff}h2{font-size:20px}button{border:1px solid}</style>
      <header>Surrounding navigation</header><div id="preview"></div><footer>Surrounding footer</footer><script src="/component.js"></script>`)
    return
  }
  if (request.url === '/gated-preview') {
    response.end('<title>Preview</title><h1>Verify you are human</h1><section id="card">Review build 81</section>'); return
  }
  if (request.url === '/covered-preview') {
    response.end('<title>Preview</title><section id="card">Review build 81</section><div style="position:fixed;inset:0;background:white">Overlay</div>'); return
  }
  if (request.url === '/sso/settings') { response.end('<title>SSO settings</title><h1>SSO settings</h1><p>Acme identity provider</p>'); return }
  if (request.url === '/tall') { response.end('<title>Document</title><main style="height:1500px;background:#eee"><h1>Long document</h1></main>'); return }
  if (request.url === '/challenge') { response.end('<title>Just a moment...</title><h1>Verify you are human</h1>'); return }
  response.end(request.url === '/login'
    ? '<title>Sign in</title><h1>Sign in</h1><input type="password">'
    : '<title>Review</title><h1>Review build 81</h1><p>Signing password</p><img src="/asset.png" width="32" height="32"><input type="password" value="fixture-only-hidden-value">')
})
let browser
const previousApp = process.env.PENX_IMPORT_APP_PATH
const previousProfile = process.env.PENX_IMPORT_PROFILE
try {
  process.env.PENX_IMPORT_APP_PATH = join(dir, 'absent-pencil-app')
  await build({ entryPoints: { state: src, kit: join(root, 'dsh-plugin/src/import/prepare-capture.ts'), render: join(root, 'dsh-plugin/src/render/index.ts'),
    classic: join(root, 'dsh-plugin/src/import/index.ts') },
    bundle: true, platform: 'node', format: 'esm', target: 'node22', outdir: dir, outExtension: { '.js': '.mjs' } })
  const { importPage, childEnvironment, runImportChild } = await import(pathToFileURL(join(dir, 'classic.mjs')).href)
  const simulateDesktop = !process.versions.electron
  if (simulateDesktop) Object.defineProperty(process.versions, 'electron', { value: 'test', configurable: true })
  try {
    const child = await runImportChild(['-p', 'process.env.ELECTRON_RUN_AS_NODE'], { cwd: dir, env: childEnvironment(dir), timeout: 5000 })
    assert.equal(child.stdout.trim(), '1', 'Desktop capture helpers must run as Node after isolating their environment')
  } finally {
    if (simulateDesktop) delete process.versions.electron
  }
  const { importPageState } = await import(pathToFileURL(join(dir, 'state.mjs')).href)
  const input = join(dir, 'capture.json')
  const out = name => join(dir, `${name}.pen`)
  const run = (name, expectedText) => importPageState(root, { captureFile: input, expectedText, out: out(name) })
  const save = value => writeFile(input, JSON.stringify(value))
  await save(capture())
  const first = await run('good', 'Review build 81')
  assert.equal(first.status, 'verified', JSON.stringify(first))
  assert.equal(first.verification.converter, 'portable-dom')
  assert.equal(first.verification.render.status, 'passed')
  assert.equal(first.verification.expectedTextMatched, true)
  assert.equal(first.verification.assetsChecked, 1)
  assert.equal(first.verification.assetsDecoded, 1)
  const design = await readFile(first.out, 'utf8')
  assert.ok(design.includes(`${basename(first.assetDirectory)}/image-1.png`))
  await assert.rejects(() => run('good', undefined), /already exists/)
  assert.equal(await readFile(first.out, 'utf8'), design)
  assert.equal((await run('mismatch', 'missing')).status, 'blocked')
  assert.equal((await run('candidate')).status, 'needs_confirmation')
  const legacy = capture()
  delete legacy.payload.snapshot.scope; delete legacy.payload.snapshot.textVisibility; delete legacy.payload.snapshot.root.children[0].foreground
  await save(legacy)
  const old = await run('legacy', 'Review build 81')
  assert.equal(old.status, 'partial'); assert.equal(old.verification.editableTextMatched, true); assert.equal(old.verification.expectedTextMatched, null)
  assert.ok(old.warnings.some(warning => warning.includes('foreground')))
  const partial = capture(); partial.warnings.push('An embedded chart was unavailable.')
  await save(partial)
  assert.equal((await run('partial', 'Review build 81')).status, 'partial')
  await save(capture())
  const unrendered = await importPageState(join(dir, 'missing-render-helper'), { captureFile: input, expectedText: 'Review build 81', out: out('unrendered') })
  assert.equal(unrendered.verification.render.status, 'failed')
  assert.equal(unrendered.status, 'partial')
  const corrupt = capture()
  corrupt.payload.images[0].base64 = Buffer.from(validPng, 'base64').subarray(0, 25).toString('base64')
  await save(corrupt)
  const undecodable = await run('damaged', 'Review build 81')
  assert.notEqual(undecodable.status, 'verified')
  const nested = capture(); nested.payload.snapshot.extra = JSON.parse('['.repeat(300) + '0' + ']'.repeat(300))
  await save(nested)
  await assert.rejects(() => run('too-deep'), /nesting/)
  const bad = capture(); bad.payload.images[0].name = '../escape'
  await save(bad)
  await assert.rejects(() => run('unsafe'), /Unsafe asset name/)
  delete bad.payload.images[0].name; bad.payload.images[0].url = 'https://site.invalid/%2Fescape.png'
  await save(bad)
  await assert.rejects(() => run('unsafe'), /Unsafe asset filename/)
  assert.ok(!(await readdir(dir)).includes('unsafe.pen'))
  assert.ok(!(await readdir(dir)).includes('mismatch.pen'))
  await save(capture())
  const before = (await readdir(dir)).filter(name => name.startsWith('penx-assets-')).length
  const race = await Promise.allSettled([run('race', 'Review build 81'), run('race', 'Review build 81')])
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal((await readdir(dir)).filter(name => name.startsWith('penx-assets-')).length, before + 1)
  await assert.rejects(() => importPageState(root, { captureFile: input, out: out('aborted'), signal: AbortSignal.abort() }), { name: 'AbortError' })
  const component = await build({ stdin: { resolveDir: join(root, 'dsh-plugin'), contents: `
    import React from 'react'; import { createRoot } from 'react-dom/client';
    const e = React.createElement;
    setTimeout(() => createRoot(document.querySelector('#preview')).render(e(React.Fragment, null,
      e('section', { id: 'card', className: 'preview-card' }, e('h2', null, 'React settings card'), e('button', null, 'Save changes')),
      e('section', { className: 'preview-card', style: { opacity: 0 } }, 'Hidden settings'),
      e('section', { id: 'hidden', hidden: true }, 'Hidden match'))), 250);
  ` }, bundle: true, platform: 'browser', write: false, define: { 'process.env.NODE_ENV': '"production"' } })
  componentScript = component.outputFiles[0].text
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  // This nonexistent sentinel would fail a persistent-context launch. The anonymous path must ignore it.
  process.env.PENX_IMPORT_PROFILE = join(dir, 'unused-profile')
  const anon = (path, name, expectedText) => importPageState(root, { url: origin + path, out: out(name), expectedText, wait: 0 })
  const settings = await anon('/settings?q=discard#fragment', 'settings', 'Review build 81')
  assert.equal(settings.ok, true, JSON.stringify(settings))
  assert.equal(settings.verification.converter, 'portable-dom')
  assert.equal(settings.url, origin + '/settings')
  assert.equal(settings.verification.assetsDecoded, 1)
  assert.ok(!(await readFile(settings.out, 'utf8')).includes('fixture-only-hidden-value'))
  assert.equal((await anon('/private', 'login')).status, 'blocked')
  assert.equal((await anon('/login', 'explicit-login', 'Sign in')).ok, true)
  assert.equal((await anon('/denied', 'denied', 'No')).status, 'blocked')
  assert.equal((await anon('/challenge', 'challenge', 'Verify you are human')).status, 'blocked')
  assert.equal((await anon('/sso/settings', 'sso', 'Acme identity provider')).status, 'partial')
  const tall = await anon('/tall', 'tall', 'Long document')
  assert.equal(tall.verification.captureScope, 'full_page'); assert.ok(tall.verification.render.height >= 1500, JSON.stringify(tall))
  const region = (name, selector, expectedText, path = '/component') => importPageState(root, {
    url: origin + path, selector, expectedText, viewport: '480x360', wait: 0, out: out(name),
  })
  const card = await region('live-component', '#card', 'React settings card')
  assert.equal(card.status, 'verified', JSON.stringify(card))
  assert.equal(card.verification.captureScope, 'region')
  assert.deepEqual(card.verification.region, { selector: '#card', bounds: { x: 40, y: 240, width: 260, height: 120 }, viewport: { width: 480, height: 360 } })
  assert.deepEqual(card.verification.render, { engine: 'css-preview', status: 'passed', width: 260, height: 120 })
  const importedCard = await readFile(card.out, 'utf8')
  assert.ok(importedCard.includes('React settings card') && importedCard.includes('Save changes'))
  assert.doesNotMatch(importedCard, /Surrounding navigation|Surrounding footer|Hidden settings/)
  for (const [name, selector, expectedText, path, reason] of [
    ['outside', '#card', 'Surrounding footer', '/component', /absent from the editable/],
    ['invalid-selector', '[', undefined, '/component', /Invalid CSS selector/],
    ['missing-selector', '#missing', undefined, '/component', /matched no element/],
    ['ambiguous-selector', '.preview-card', undefined, '/component', /more than one element/],
    ['hidden-selector', '#hidden', undefined, '/component', /hidden or has no visible bounds/],
    ['covered-selector', '#card', 'Review build 81', '/covered-preview', /element is covered/],
    ['scoped-login', '#missing', 'Development workspace', '/private', /login screen/],
    ['scoped-challenge', '#card', 'Review build 81', '/gated-preview', /access challenge/],
  ]) {
    const blocked = await region(name, selector, expectedText, path)
    assert.equal(blocked.status, 'blocked', JSON.stringify(blocked))
    assert.match(blocked.reason, reason)
    assert.ok(!(await readdir(dir)).includes(`${name}.pen`))
  }
  assert.ok(!(await readdir(dir)).includes('unused-profile'))
  const classic = await importPage(root, { url: `${origin}/settings`, out: out('classic'), viewport: '360x200', wait: 0, x: 20, y: 40 })
  assert.equal(classic.converter, 'portable-dom')
  assert.equal((await importPage(root, { url: `${origin}/tall`, out: classic.out, viewport: '360x200', wait: 0 })).created, false)
  assert.deepEqual(JSON.parse(await readFile(classic.out)).children.map(frame => [frame.x, frame.y]), [[20, 40], [0, 0]])

  const { preparePageCapture } = await import(pathToFileURL(join(dir, 'kit.mjs')).href)
  const { renderFrame } = await import(pathToFileURL(join(dir, 'render.mjs')).href)
  const kit = await preparePageCapture(root, join(dir, 'capture-kit'))
  const executablePath = await findBrowser()
  assert.ok(executablePath, 'A local Chrome or Chromium is required by this test')
  browser = await chromium.launch({ executablePath })
  const page = await browser.newPage({ viewport: { width: 360, height: 200 } })
  await page.goto(`${origin}/sso/settings`)
  await page.addScriptTag({ path: kit.rendererScript })
  const clippedWarnings = await page.evaluate(async () => {
    const box = document.createElement('div')
    box.id = 'fractional-box'
    box.style.cssText = 'position:fixed;left:32px;top:32px;width:120px;height:122.390625px;background:white'
    box.textContent = 'Fractional region'
    document.body.append(box)
    const captureRegion = async () => (await penxPageCapture.captureSelection('#fractional-box', { scroll: false })).envelope.warnings
    const visible = await captureRegion()
    box.style.height = '190px'
    const clipped = await captureRegion()
    box.remove()
    return [visible, clipped]
  })
  const clipWarning = 'The selected element extends beyond the visible capture bounds.'
  assert.ok(!clippedWarnings[0].includes(clipWarning) && clippedWarnings[1].includes(clipWarning))
  const sample = () => page.evaluate(() => globalThis.penxPageCapture.capture())
  await save(await sample())
  const short = await run('short', 'Acme identity provider')
  assert.equal(short.status, 'verified', JSON.stringify(short))
  assert.deepEqual(short.verification.render, { engine: 'css-preview', status: 'passed', width: 360, height: 200 })
  const frame = JSON.parse(await readFile(short.out)).children[0]
  assert.deepEqual([frame.width, frame.height], [360, 200])
  await page.evaluate(() => {
    const front = document.createElement('div')
    front.style.cssText = 'position:fixed;inset:0;background:white;z-index:10'
    front.textContent = 'Foreground panel'
    document.body.append(front)
  })
  await save(await sample())
  const covered = await run('covered', 'Acme identity provider')
  assert.equal(covered.status, 'blocked'); assert.equal(covered.verification.editableTextMatched, true); assert.equal(covered.verification.expectedTextMatched, false)
  assert.ok(!(await readdir(dir)).includes('covered.pen'))
  assert.equal((await run('front', 'Foreground panel')).verification.expectedTextMatched, true)
  await page.evaluate(() => { document.body.lastElementChild.style.pointerEvents = 'none' })
  await save(await sample())
  assert.equal((await run('paint-only-cover', 'Acme identity provider')).status, 'blocked')

  await page.evaluate(() => {
    document.body.lastElementChild.remove()
    const progress = document.createElement('progress')
    progress.style.cssText = 'width:200px;height:16px;accent-color:rgb(12,90,175)'
    progress.max = 100; document.body.append(progress)
  })
  const painted = []
  for (const value of [10, 90]) {
    await page.locator('progress').evaluate((el, v) => { el.value = v }, value)
    const envelope = await sample()
    function findProgress(node) { return node.tag === 'progress' ? node : node.children.map(findProgress).find(Boolean) }
    assert.deepEqual(findProgress(envelope.payload.snapshot.root).progress, { value, max: 100 })
    await save(envelope)
    const state = await run(`progress-${value}`, 'Acme identity provider')
    assert.equal(state.status, 'partial', JSON.stringify(state))
    assert.ok(state.warnings.some(warning => warning.includes('progress')))
    const png = PNG.sync.read((await renderFrame(root, { file_path: state.out, frame_id: state.rootId })).png)
    let area = 0
    for (let i = 0; i < png.data.length; i += 4) if (png.data[i] === 12 && png.data[i + 1] === 90 && png.data[i + 2] === 175) area++
    painted.push(area)
  }
  assert.ok(painted[0] > 0 && painted[1] >= painted[0] * 8, `Painted progress areas: ${painted}`)
  await page.locator('progress').evaluate(el => el.removeAttribute('value'))
  await save(await sample())
  assert.ok((await run('indeterminate', 'Acme identity provider')).warnings.some(warning => warning.includes('indeterminate')))

  await page.evaluate(() => {
    document.body.innerHTML = '<p>Identity settings</p><input type="range" value="73"><meter min="0" max="100" value="70"></meter>'
      + '<input type="checkbox" checked><select><option>Free</option><option selected>Team</option></select>'
  })
  const controls = await sample()
  function controlsOf(node) { return [node, ...(node.children ?? []).flatMap(controlsOf)] }
  const nodes = controlsOf(controls.payload.snapshot.root)
  assert.equal(nodes.find(node => node.inputType === 'checkbox').text, '✓')
  assert.equal(nodes.find(node => node.tag === 'select').text, 'Team')
  const slider = nodes.find(node => node.inputType === 'range')
  assert.equal(slider.text, '73'); assert.notEqual(slider.foreground, true)
  await save(controls)
  const degraded = await run('other-controls', 'Identity settings')
  assert.equal(degraded.status, 'partial')
  assert.ok(degraded.warnings.some(warning => warning.includes('meter')))
  assert.ok(degraded.warnings.some(warning => warning.includes('slider')))
  // Some earlier hit-test captures marked a slider's numeric value as visible text.
  slider.foreground = true
  await save(controls)
  const valueOnly = await run('slider-number', '73')
  assert.equal(valueOnly.status, 'blocked'); assert.equal(valueOnly.verification.expectedTextMatched, false)
  await page.evaluate(() => {
    document.body.innerHTML = '<header>Outside the selected element</header><section style="position:absolute;left:49px;top:72px;width:210px;height:105px;background:oklch(100% 0 0)">'
      + '<button disabled aria-label="Save this page">Save this page</button><input type="checkbox" checked>'
      + '<input placeholder="Project title" value="Editable project" name="arbitrary-id" data-token="LEAK-ATTRIBUTE">'
      + '<input type="password" value="LEAK-CREDENTIAL" placeholder="LEAK-PLACEHOLDER"><iframe title="unrelated" srcdoc="LEAK-IFRAME"></iframe></section>'
  })
  const scoped = await page.locator('section').evaluate(root => globalThis.penxPageCapture.capture({ root }))
  assert.deepEqual(scoped.payload.snapshot.viewport, { w: 210, h: 105 })
  for (const absent of ['Outside the selected element', 'LEAK-', 'arbitrary-id']) assert.ok(!JSON.stringify(scoped).includes(absent), absent)
  const result = await importPageState(root, { capture: scoped, out: out('scoped'), expectedText: 'Save this page' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.verification.converter, 'portable-dom')
  const [scope] = JSON.parse(await readFile(result.out)).children
  assert.deepEqual([scope.width, scope.height], [210, 105])
  const captured = controlsOf(scope)
  assert.ok(captured.some(node => node.name === 'section' && node.fill === '#ffffff'))
  const semantics = captured.flatMap(node => node.metadata?.penxControl ?? [])
  assert.ok(semantics.some(control => control.element === 'button' && control.disabled && control.label === 'Save this page'))
  assert.ok(semantics.some(control => control.element === 'input' && control.type === 'checkbox' && control.checked === true))
  assert.ok(semantics.some(control => control.type === 'text' && control.placeholder === 'Project title' && control.contentSource === 'value' && !Object.hasOwn(control, 'value')))
  assert.ok(captured.some(node => node.type === 'text' && node.content === 'Editable project'))
  await page.evaluate(() => {
    document.body.innerHTML = '<section><button>Editable caption</button><button aria-label="Close panel">×</button>'
      + '<span id="action">Open panel</span><button aria-labelledby="action">+</button>'
      + '<label for="draft">Draft title</label><input id="draft" placeholder="Same string" value="Same string">'
      + '<textarea placeholder="Same string"></textarea><input type="password" placeholder="Sensitive text" value="Sensitive value">'
      + '<a href="https://removed.invalid/?token=PRIVATE-LINK#fragment" target="PRIVATE-TARGET"><span>浏览 skills.sh 目录</span></a>'
      + '<a href="/icon" aria-label="Open directory">↗</a><a>Plain anchor</a></section>'
  })
  const controlsEnvelope = await page.locator('section').evaluate(root => globalThis.penxPageCapture.capture({ root }))
  const controlsJson = JSON.stringify(controlsEnvelope)
  for (const omitted of ['Sensitive value', 'removed.invalid', 'PRIVATE-LINK', 'PRIVATE-TARGET']) assert.ok(!controlsJson.includes(omitted))
  const capturedLink = controlsOf(controlsEnvelope.payload.snapshot.root).find(node => node.control?.element === 'a' && !node.control.label)
  assert.deepEqual(capturedLink?.control, { element: 'a' })
  Object.assign(capturedLink.control, { href: 'https://removed.invalid/?token=INJECTED-LINK', target: '_blank', disabled: true })
  const controlsResult = await importPageState(root, { capture: controlsEnvelope, out: out('accessible-controls') })
  assert.equal(controlsResult.ok, true, JSON.stringify(controlsResult))
  const layerNodes = controlsOf(JSON.parse(await readFile(controlsResult.out)).children[0])
  const retained = layerNodes.filter(node => node.metadata?.penxControl)
  const implicit = retained.find(node => node.children.some(child => child.content === 'Editable caption'))
  assert.ok(implicit && !Object.hasOwn(implicit.metadata.penxControl, 'label'))
  for (const label of ['Close panel', 'Open panel']) assert.ok(retained.some(node => node.metadata.penxControl.label === label))
  const draft = retained.find(node => node.metadata.penxControl.label === 'Draft title')
  assert.equal(draft?.metadata.penxControl.contentSource, 'value')
  assert.equal(draft?.children[0].content, 'Same string')
  const textarea = retained.find(node => node.metadata.penxControl.element === 'textarea')
  assert.equal(textarea?.metadata.penxControl.contentSource, 'placeholder')
  assert.equal(textarea?.children[0].content, 'Same string')
  const password = retained.find(node => node.metadata.penxControl.type === 'password')
  assert.ok(password && !Object.hasOwn(password.metadata.penxControl, 'contentSource') && password.children.length === 0)
  const links = retained.filter(node => node.metadata.penxControl.element === 'a')
  assert.deepEqual(links.map(node => node.metadata.penxControl), [{ element: 'a' }, { element: 'a', label: 'Open directory' }])
  assert.ok(controlsOf(links[0]).some(node => node.type === 'text' && node.content === '浏览 skills.sh 目录'))
  assert.ok(layerNodes.some(node => node.type === 'text' && node.content === 'Plain anchor'))

  await page.evaluate(() => {
    document.body.innerHTML = '<section style="width:300px;height:180px;background:white;color:black;font:16px/28px Arial">'
      + '<div style="padding:10px">Single baseline</div>'
      + '<div style="width:70px">A text run that wraps</div>'
      + '<input style="font:inherit" value="Form caption"></section>'
  })
  const baselineSection = page.locator('section')
  const baselineEnvelope = await baselineSection.evaluate(root => globalThis.penxPageCapture.capture({ root }))
  const runs = controlsOf(baselineEnvelope.payload.snapshot.root)
  const single = runs.find(node => node.text === 'Single baseline')
  const multiline = runs.find(node => node.text === 'A text run that wraps')
  assert.equal(single.textBox, 'range-single-line')
  assert.equal(multiline.textBox, undefined)
  assert.equal(runs.find(node => node.text === 'Form caption').textBox, undefined)
  const aligned = await importPageState(root, { capture: baselineEnvelope, out: out('single-baseline') })
  assert.equal(aligned.ok, true, JSON.stringify(aligned))
  delete single.textBox
  const oldLineBox = await importPageState(root, { capture: baselineEnvelope, out: out('legacy-single-baseline') })
  assert.equal(oldLineBox.ok, true, JSON.stringify(oldLineBox))
  const sourceImage = PNG.sync.read(await baselineSection.screenshot())
  const previewImage = PNG.sync.read((await renderFrame(root, { file_path: aligned.out, frame_id: aligned.rootId })).png)
  const oldPreview = PNG.sync.read((await renderFrame(root, { file_path: oldLineBox.out, frame_id: oldLineBox.rootId })).png)
  const firstInkRow = png => {
    for (let y = 0; y < 42; y++) {
      for (let x = 8; x < 150; x++) {
        const index = (y * png.width + x) * 4
        if (png.data[index] < 90 && png.data[index + 1] < 90 && png.data[index + 2] < 90 && png.data[index + 3] === 255) return y
      }
    }
    return -1
  }
  const sourceInk = firstInkRow(sourceImage), previewInk = firstInkRow(previewImage), oldInk = firstInkRow(oldPreview)
  assert.ok(sourceInk >= 0 && previewInk >= 0 && Math.abs(sourceInk - previewInk) <= 1,
    `Single-line baseline differs: source row ${sourceInk}, imported row ${previewInk}`)
  assert.ok(oldInk - sourceInk >= 4, `Legacy Range box should reproduce the leading shift, source row ${sourceInk}, imported row ${oldInk}`)
  console.log(`Portable state tests passed with Pencil absent. Short viewport 360×200, selected element 210×105. Progress fill ${painted.join(' → ')} pixels. Single-line text source row ${sourceInk}, previous import row ${oldInk}, corrected import row ${previewInk}.`)
} finally {
  if (previousApp === undefined) delete process.env.PENX_IMPORT_APP_PATH
  else process.env.PENX_IMPORT_APP_PATH = previousApp
  if (previousProfile === undefined) delete process.env.PENX_IMPORT_PROFILE
  else process.env.PENX_IMPORT_PROFILE = previousProfile
  await browser?.close()
  server.close()
  await rm(dir, { recursive: true, force: true })
}
