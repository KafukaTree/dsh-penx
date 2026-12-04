// Exercises the generated kit in an isolated real Chrome process without a debugger.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { findBrowser } from './runtime-paths.mjs'

const project = fileURLToPath(new URL('../../', import.meta.url))
const testDir = await mkdtemp(join(tmpdir(), 'penx-current-page-test-'))
const run = promisify(execFile)
const redactions = ['EXAMPLE-PASSWORD', 'EXAMPLE-OTP', 'EXAMPLE-HIDDEN', 'EXAMPLE-QUERY', 'EXAMPLE-HASH', 'EXAMPLE-DATASET', 'EXAMPLE-HREF']
let server
try {
  const modulePath = join(testDir, 'prepare.mjs')
  await build({ entryPoints: [join(project, 'dsh-plugin/src/import/prepare-capture.ts')], outfile: modulePath, bundle: true, platform: 'node', format: 'esm', target: 'node22' })
  const { preparePageCapture } = await import(pathToFileURL(modulePath))
  const kit = join(testDir, 'kit')
  const [prepared, again] = await Promise.all([preparePageCapture(project, kit), preparePageCapture(project, kit)])
  assert.deepEqual(prepared, again)
  const capturedModule = await readFile(prepared.rendererScript)
  assert.deepEqual(await readFile(prepared.devSourceModule), await readFile(join(project, 'pen-import/dev-source.mjs')))
  const manifest = JSON.parse(await readFile(join(prepared.extensionDirectory, 'manifest.json'), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting'])
  assert.equal(manifest.host_permissions, undefined)
  const conflict = join(testDir, 'conflict')
  await mkdir(conflict); await writeFile(join(conflict, 'dev-source.mjs'), 'existing')
  await assert.rejects(preparePageCapture(project, conflict), /empty output directory/u)
  assert.deepEqual(await readdir(conflict), ['dev-source.mjs'])
  assert.equal(await readFile(join(conflict, 'dev-source.mjs'), 'utf8'), 'existing')

  const optional = file => readFile(join(project, file)).catch(error => { if (error.code !== 'ENOENT') throw error })
  const font = await optional('asar-out/out/editor/fonts/InterDisplay-Regular.woff2')
  const video = await optional('asar-out/out/editor/videos/onboarding-intro.mp4')
  const result = Promise.withResolvers()
  const requests = []
  const fixture = `<!doctype html><meta charset="utf-8"><title>Controlled app</title>
    <style>${font ? `@font-face{font-family:TestCaptureFont;src:url(data:font/woff2;base64,${font.toString('base64')}) format('woff2')}` : ''}
      body{height:2500px;margin:0} dialog{width:370px;max-height:400px} p{font-family:TestCaptureFont} canvas,img,video{width:12px;height:12px} aside{position:sticky;top:0}
      section{height:30px;overflow:auto}section div{height:60px} svg{color:rgb(32,64,96)}
      #gradient-demo .start{stop-color:currentColor} #gradient-demo .end{stop-color:oklch(45.2% .313 264.05);stop-opacity:.4}</style>
    <svg aria-hidden="true" style="position:absolute;width:0;height:0;color:purple"><symbol id="shared-icon" viewBox="0 0 16 16"><rect x="2" y="2" width="6" height="12" fill="currentColor"/><path d="M10 2H14V14H10Z"/></symbol></svg>
    <aside>Sticky bar</aside><div style="height:240px">Offscreen label</div><p>Current viewport</p>
    <dialog data-test="EXAMPLE-DATASET"><p>Open settings dialog</p><input id="draft" value="stale"><input id="secret" type="password" value="EXAMPLE-PASSWORD">
    <input aria-label="Verification code" value="EXAMPLE-OTP"><input type="hidden" value="EXAMPLE-HIDDEN"><select><option>Old selection</option><option>Active selection</option></select>
    <input type="checkbox" checked><section><div>Scrolled content</div><div>Visible tail</div></section>
     <svg width="12" height="12" viewBox="0 0 12 12" aria-label="icon"><path fill="currentColor" d="M1 1H10V10Z"/></svg>
     <svg width="28" height="16" style="color:rgb(12,98,73);fill:rgb(90,45,160)"><use href="#shared-icon" x="4" width="16" height="16"/></svg>
     <svg id="gradient-demo" width="60" height="20" viewBox="0 0 60 20" style="color:rgb(255,0,0)">
       <defs><linearGradient id="authored-linear" gradientUnits="userSpaceOnUse" x2="20" y2="0" gradientTransform="translate(0
         0)">
         <stop class="start" offset="0" data-private="EXAMPLE-GRADIENT"/><stop class="end" offset="100%"/>
       </linearGradient><radialGradient id="authored-radial"><stop stop-color="white"/><stop offset="1" stop-color="black"/></radialGradient></defs>
       <rect id="absolute-paint" width="20" height="20"/><rect y="18" width="20" height="2" fill="url(#authored-linear)"/>
       <rect x="30" width="20" height="20" fill="url(#authored-radial)"/>
     </svg><svg id="unsupported-gradient" width="8" height="8"><defs>
       <linearGradient id="linked-gradient" href="#authored-linear"/>
     </defs><rect width="8" height="8" fill="url(#linked-gradient)"/>
     <rect width="8" height="8" stroke="url('data:image/svg+xml,EXAMPLE-EXTERNAL#paint')"/></svg>
    <canvas width="12" height="12"></canvas><img alt="" width="12" height="12">${video ? `<video muted preload="auto" src="data:video/mp4;base64,${video.toString('base64')}"></video>` : ''}<a href="/hidden-link?token=EXAMPLE-HREF">Details</a></dialog>
    <script src="/kit.js"></script><script>
    (async()=>{try{
      const dialog = document.querySelector('dialog'), section = document.querySelector('section')
      const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d')
      ctx.fillStyle = '#009922';ctx.fillRect(0,0,12,12)
      const img = document.querySelector('img'); img.src = canvas.toDataURL(); await img.decode()
      const video = document.querySelector('video')
      if (video && video.readyState < 2) await new Promise((resolve,reject)=>{video.addEventListener('loadeddata',resolve,{once:true});video.addEventListener('error',reject,{once:true})})
       dialog.showModal();document.querySelector('#draft').value='Current draft';document.querySelector('select').selectedIndex=1
       document.querySelector('#absolute-paint').style.fill='url("'+location.href.split('#')[0]+'#authored-linear")'
      document.querySelector('#draft').focus();window.scrollTo(0,200);section.scrollTop=34
      Object.defineProperty(document.querySelector('#secret'),'value',{get(){throw new Error('Password read')}})
      await document.fonts.ready
      const state=()=>JSON.stringify([scrollY,section.scrollTop,dialog.open,document.activeElement.id,document.querySelector('#draft').value,document.querySelector('aside').getAttribute('style'),video?.paused,video?.currentTime])
      const before=state();let mutations=0;const observer=new MutationObserver(records=>mutations+=records.length)
      observer.observe(document,{subtree:true,childList:true,attributes:true,characterData:true})
      const envelope=await penxPageCapture.capture();await Promise.resolve();observer.disconnect()
      const queue=[envelope.payload.snapshot.root];let sprite
      while(queue.length){const node=queue.pop();if(node.svgSource?.includes('M10 2H14V14H10Z'))sprite=node.svgSource;queue.push(...node.children)}
      if(!sprite)throw Error('Missing page-local symbol')
      const image=new Image();image.src='data:image/svg+xml,'+encodeURIComponent(sprite);await image.decode()
      const checks=document.createElement('canvas');checks.width=28;checks.height=16;const context=checks.getContext('2d');context.drawImage(image,0,0)
      const spritePixels=[2,8,15].map(x=>[...context.getImageData(x,7,1,1).data])
       const gradient = await penxPageCapture.capture({root:document.querySelector('#gradient-demo')})
       const gradientSvg = gradient.payload.snapshot.root.children[0].svgSource
       const rendered = new Image();rendered.src='data:image/svg+xml,'+encodeURIComponent(gradientSvg);await rendered.decode()
       const sample=document.createElement('canvas');sample.width=60;sample.height=20
       const pixels=sample.getContext('2d');pixels.drawImage(rendered,0,0)
       const gradientPixels=[[1,10],[18,10],[40,10],[30,10]].map(([x,y])=>[...pixels.getImageData(x,y,1,1).data])
       const unsupported = await penxPageCapture.capture({root:document.querySelector('#unsupported-gradient')})
       await fetch('/result',{method:'POST',body:JSON.stringify({envelope,before,after:state(),mutations,spritePixels,gradientSvg,gradientPixels,gradientWarnings:gradient.warnings,unsupportedWarnings:unsupported.warnings})})
    }catch(e){await fetch('/result',{method:'POST',body:JSON.stringify({error:String(e)})})}})()
    </script>`

  server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    requests.push(`${req.method} ${pathname}`)
    if (pathname === '/app') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(fixture) }
    else if (pathname === '/kit.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); res.end(capturedModule) }
    else if (pathname === '/result' && req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      result.resolve(JSON.parse(Buffer.concat(chunks).toString())); res.end('ok')
    } else { res.writeHead(404); res.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/app`
  const chrome = process.env.PENX_TEST_CHROME || await findBrowser()
  assert.ok(chrome, 'A local Chrome or Chromium is required by this test')
  const flags = ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-sync', '--disable-background-networking', '--use-mock-keychain', `--user-data-dir=${join(testDir, 'browser')}`, '--window-size=1000,900', '--dump-dom', '--virtual-time-budget=10000']
  await run(chrome, [...flags, `${url}?session=EXAMPLE-QUERY#EXAMPLE-HASH`], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 })
  const report = await Promise.race([result.promise, new Promise((_, reject) => { setTimeout(() => reject(new Error('Chrome did not return a report')), 1500).unref() })])
  assert.ifError(report.error)
  assert.equal(report.before, report.after)
  assert.equal(report.mutations, 0)
  const env = report.envelope, payload = env.payload, text = JSON.stringify(env)
  assert.equal(env.format, 'penx-page-capture'); assert.equal(env.version, 1); assert.equal(payload.version, 1)
  assert.equal(env.title, 'Controlled app'); assert.equal(env.url, url); assert.equal(payload.snapshot.url, url)
  assert.deepEqual(payload.snapshot.scroll, { x: 0, y: 200 })
  for (const value of [...redactions, 'Old selection', 'stale', 'Offscreen label']) assert.ok(!text.includes(value), `Unexpected ${value}`)
  const nodes = [], walk = node => { nodes.push(node); for (const child of node.children) walk(child) }; walk(payload.snapshot.root)
  assert.equal(payload.snapshot.scope, 'viewport'); assert.equal(payload.snapshot.textVisibility, 'hit-test-v1')
  for (const label of ['Current draft', 'Active selection', 'Open settings dialog', '✓']) assert.ok(nodes.some(node => node.text === label && node.foreground), label)
  assert.ok(nodes.some(node => node.text === 'Current viewport' && node.foreground === false))
  assert.ok(nodes.some(node => node.tag === 'section' && node.scroll.y === 34))
  assert.ok(nodes.some(node => node.tag === 'dialog' && node.style.zIndex === '2147483647'))
  assert.ok(nodes.some(node => node.style.zIndex === '2147483646' && node.style.backgroundColor === 'rgba(0, 0, 0, 0.1)'))
  const passwordBox = nodes.find(node => node.inputType === 'password')
  assert.ok(passwordBox && passwordBox.rect.w > 0 && passwordBox.style.borderTopWidth !== '0px')
  assert.equal(passwordBox.text, undefined); assert.deepEqual(passwordBox.children, [])
  const link = nodes.find(node => node.tag === 'a')
  assert.deepEqual(link?.control, { element: 'a' })
  assert.equal(link.children[0].text, 'Details')
  assert.ok(nodes.some(node => node.svgSource?.includes('rgb(32, 64, 96)') && node.svgSource.includes('M1 1H10V10Z')))
   assert.deepEqual(report.spritePixels, [[0,0,0,0], [12,98,73,255], [90,45,160,255]])
   assert.ok(!text.includes('#shared-icon'))
  assert.deepEqual(report.gradientWarnings, [])
  assert.match(report.gradientSvg, /<linearGradient[^>]*id="gradient-1"/u)
  assert.match(report.gradientSvg, /<radialGradient[^>]*id="gradient-2"/u)
  assert.match(report.gradientSvg, /gradientTransform="translate\(0 0\)"/u)
  assert.equal(report.gradientSvg.match(/url\(#gradient-1\)/gu).length, 2)
  assert.doesNotMatch(text, /authored-linear|authored-radial|linked-gradient|EXAMPLE-GRADIENT|EXAMPLE-EXTERNAL/)
  const [red, blue, center, edge] = report.gradientPixels
  assert.ok(red[0] > 220 && red[2] < 35 && red[3] > 220, JSON.stringify(red))
  assert.ok(blue[2] > 220 && blue[0] < 35 && blue[3] >= 102 && blue[3] < 140, JSON.stringify(blue))
  assert.ok(center[0] > 220 && edge[0] < 35 && center[3] === 255 && edge[3] === 255, JSON.stringify([center, edge]))
  assert.ok(report.unsupportedWarnings.some(warning => warning.includes('inline SVG features')))
  assert.equal(payload.images.length, video ? 3 : 2)
  if (video) assert.ok(nodes.some(node => node.tag === 'video' && node.imageSrc))
  for (const image of payload.images) {
    assert.match(image.url, /^https:\/\/penx-assets\.invalid\/image-\d+\.png$/u)
    assert.equal(Buffer.from(image.base64, 'base64').subarray(1,4).toString(), 'PNG')
  }
  assert.equal(payload.fonts.length, font ? 1 : 0)
  if (font) {
    assert.match(payload.fonts[0].url, /^https:\/\/penx-assets\.invalid\/font-\d+\.woff2$/u)
    assert.deepEqual(Buffer.from(payload.fonts[0].base64, 'base64'), font)
  }
  assert.ok(env.warnings.some(warning => warning.includes('Sensitive')))
  assert.deepEqual(requests.filter(path => path !== 'GET /favicon.ico'), ['GET /app', 'GET /kit.js', 'POST /result'])

  const local = join(testDir, 'owned-renderer.html')
  await writeFile(local, `<body>Desktop renderer<script src="${pathToFileURL(prepared.rendererScript).href}"></script><output></output><script>penxPageCapture.capture().then(e=>{document.querySelector('output').textContent=JSON.stringify([e.url,e.payload.snapshot.url])})</script>`)
  const localBrowser = await chromium.launch({ executablePath: chrome, chromiumSandbox: true, args: ['--use-mock-keychain'] })
  try {
    const page = await localBrowser.newPage()
    await page.goto(pathToFileURL(local).href)
    await page.waitForFunction(() => Boolean(document.querySelector('output')?.textContent), undefined, { timeout: 5_000 })
    assert.deepEqual(JSON.parse(await page.locator('output').textContent()), ['https://renderer.invalid/', 'https://renderer.invalid/'])
  } finally { await localBrowser.close() }
  console.log(`${(await run(chrome, ['--version'])).stdout.trim()}: ${nodes.length} layers, ${payload.images.length} PNG images, ${payload.fonts.length} font, ${report.mutations} DOM mutations, ${JSON.stringify(payload.snapshot.scroll)} scroll, sanitized HTTP/file URLs. Gradient pixels, kit conflict, and concurrent retry checks passed.`)
} finally {
  if (server) await new Promise(resolve => server.close(resolve))
  await rm(testDir, { recursive: true, force: true })
}
