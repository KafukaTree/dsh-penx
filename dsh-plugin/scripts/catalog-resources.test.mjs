import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const platforms = ['web', 'web-app', 'mobile']
const featuredIds = ['minimalistic-swiss-7', 'annotated-lookbook', 'product-data-grid-amber-night']
const legacyIds = ['penx-blueprint', 'penx-column', 'penx-grove', 'penx-signal']
const builtInSystems = ['pencil-theme', 'penx-blueprint']
const styleId = 'catalog-fixture'
const frames = id => [{ id, type: 'frame', name: 'dashboard-utility', width: 120, height: 80 }]
const webp = (runtime, platform) => join(runtime, 'style-previews', `penx-blueprint-${platform}.webp`)
const png = runtime => join(runtime, 'design-kit/penx-blueprint-system.png')

function writeEngine(engine, runtime, marker, { extraCount = 0, guide = 'Fixture guidance.' } = {}) {
  const editor = join(engine, 'out/editor')
  const entries = [styleId, ...featuredIds.toReversed(), ...Array.from({ length: extraCount }, (_, i) => `test-style-${i}`)].map((id, i) => {
    const paths = platforms.map(platform => `images/styles/${platform}/${id}-${platform}.webp`)
    for (const [index, path] of (i < 4 ? paths : []).entries()) {
      mkdirSync(dirname(join(editor, path)), { recursive: true })
      copyFileSync(webp(runtime, platforms[index]), join(editor, path))
    }
    const [web, app, mobile] = paths
    const name = i < 4 ? marker : `Test ${i} ${'Description '.repeat(19)}`
    return `{name:${JSON.stringify(name)},style:"Fixture",thumbnailWeb:"${web}",thumbnailWebApp:"${app}",thumbnailMobile:"${mobile}",params:{headings:"Inter",colorPalette:"Fixture colors",roundness:"Fixture radius"}}`
  })
  mkdirSync(join(editor, 'assets'))
  writeFileSync(join(editor, 'assets/index.js'), `[${entries.join(',')}];
    const guides={"Fixture":{content:\`${guide}\`}},
      palettes={"Fixture colors":{"accent.primary":"#1277AB"}},
      radii={"Fixture radius":{"rounded.md":10}};`)
  copyFileSync(png(runtime), join(editor, 'images/design-kit-heroui.png'))
  mkdirSync(join(engine, 'out/data'))
  writeFileSync(join(engine, 'out/data/pencil-heroui.pen'), JSON.stringify({ version: '2.25', children: frames(marker) }))
  writeFileSync(join(engine, 'out/data/pencil-demo.pen'), JSON.stringify({ version: '2.25', children: [
    { ...frames('demo-swiss')[0], name: 'Dashboard — Swiss Clean' },
    { ...frames('demo-terminal')[0], name: 'Dashboard — Terminal Technical Crisp' },
  ] }))
}

// Pass an existing release .tgz to check those exact bytes, or build from the current sources.
test('installed PenX catalog finds engine resources outside the package', async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'px-cat-')))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const home = join(work, 'home')
  mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, npm_config_cache: join(work, 'npm'),
    PENX_WORKSPACE_STATE_DIR: join(work, 'state'), PENX_LIVE_RUNTIME_DIR: join(work, 'relay') }
  const run = (command, args, environment = env) => execFileSync(command, args, { cwd: work, env: environment, encoding: 'utf8', timeout: 60_000 })
  const pack = fileURLToPath(new URL('./pack-release.mjs', import.meta.url))
  const archive = process.argv[2] ? resolve(process.argv[2]) : run(process.execPath, [pack, work], process.env).trim()
  const installed = join(work, 'node_modules/dsh-penx')
  mkdirSync(installed, { recursive: true })
  run('tar', ['-xzf', archive, '-C', installed, '--strip-components=1'])
  // The release is self-contained. Never link back into the developer checkout.
  const { dependencies = {} } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  for (const name of Object.keys(dependencies)) {
    assert.ok(existsSync(join(installed, 'node_modules', name, 'package.json')), `archive bundles ${name}`)
  }
  const launcher = join(installed, 'scripts/penx-launcher.mjs')
  const runtime = join(installed, 'runtime')

  async function withMcp(environment, verify) {
    const client = new Client({ name: 'penx-catalog-test', version: '1.0.0' })
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [launcher, 'mcp'], env: environment, stderr: 'inherit', cwd: work })
    try {
      await client.connect(transport)
      const raw = args => client.callTool({ name: 'read_penx_skill', arguments: args })
      async function skill(args, bounded = true) {
        const result = await raw(args)
        const text = result.content[0].text
        assert.equal(result.isError, false, text)
        assert.equal(result.structuredContent.result, text)
        if (bounded) assert.ok(text.length <= 8192, `${text.length} UTF-16 code units for ${JSON.stringify(args)}`)
        return JSON.parse(text)
      }
      return await verify(skill, raw)
    } finally {
      await client.close()
    }
  }

  async function withBridge(environment, verify) {
    const child = spawn(process.execPath, [launcher, 'bridge'], { cwd: work, env: environment, stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000 })
    const stopped = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    try {
      const { value } = await lines[Symbol.asyncIterator]().next()
      assert.ok(value, 'packaged bridge must announce its address')
      const { baseUrl, homeToken } = JSON.parse(value)
      async function request(path, init = {}) {
        const response = await fetch(new URL(path, baseUrl), { ...init, signal: AbortSignal.timeout(5000),
          headers: { authorization: `Bearer ${homeToken}`, 'content-type': 'application/json' } })
        assert.equal(response.status, 200, response.ok ? path : `${path} ${await response.text()}`)
        return response
      }
      async function host(name, args = {}) {
        const response = await request('/v1/host', { method: 'POST', body: JSON.stringify({ name, arguments: args }) })
        return (await response.json()).result
      }
      return await verify(host, request)
    } finally {
      lines.close()
      child.kill()
      await stopped
    }
  }

  async function check(environment, marker) {
    return withBridge(environment, async (host, request) => {
      const { systems } = await host('list_live_canvas_design_systems')
      const { styles } = await host('list_live_canvas_styles')
      const skill = (...args) => JSON.parse(run(process.execPath, [launcher, 'skill', ...args], environment))
      const templates = skill('templates')
      const resolveResource = index => {
        const { rootIndex, path } = templates.files[index]
        assert.equal(isAbsolute(path), false)
        return join(templates.fileRoots[rootIndex], path)
      }
      const ids = marker ? [styleId, ...featuredIds].sort() : []
      assert.deepEqual(systems.map(item => item.id).sort(), [...builtInSystems, ...(marker ? ['heroui'] : [])].sort())
      assert.deepEqual(styles.map(item => item.id).sort(), ids)
      assert.deepEqual(templates.styles.map(item => item.id).sort(), ids)
      assert.deepEqual(skill().styles.sort(), ids)
      assert.equal(skill().formatGuide, null)
      assert.equal(Object.hasOwn(templates, 'additionalStyles'), false)
      const featured = styles.filter(item => Number.isFinite(item.featuredRank)).sort((a, b) => a.featuredRank - b.featuredRank)
      assert.deepEqual(featured.map(item => item.id), marker ? featuredIds : [])

      const system = systems.find(item => item.id === (marker ? 'heroui' : 'penx-blueprint'))
      assert.deepEqual(Buffer.from(await (await request(system.previewUrl)).arrayBuffer()), readFileSync(png(runtime)))
      if (marker) {
        const style = styles.find(item => item.id === styleId)
        assert.equal(style.name, marker)
        for (const platform of platforms) {
          const preview = await request(style.previewUrls[platform])
          assert.deepEqual(Buffer.from(await preview.arrayBuffer()), readFileSync(webp(runtime, platform)))
        }
        const hero = templates.libraries.find(item => item.name === 'HeroUI')
        assert.equal(hero.exampleFrameId, marker)
        assert.equal(hero.exampleFileIndex, hero.fileIndex)
        assert.ok(existsSync(resolveResource(hero.fileIndex)))
        assert.equal(templates.examples.length, 2)
        assert.equal(templates.examples[0].fileIndex, templates.examples[1].fileIndex)
        assert.ok(resolveResource(templates.examples[0].fileIndex).endsWith('pencil-demo.pen'))
        assert.equal(new Set(templates.files.map((_, i) => resolveResource(i))).size, templates.files.length)
        assert.equal(new Set(templates.fileRoots).size, templates.fileRoots.length)
        const { file } = await host('open_live_canvas_design_system', { system_id: system.id, open_files: [] })
        assert.equal(dirname(file), join(env.PENX_WORKSPACE_STATE_DIR, 'Drafts'))
        assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).children, frames(marker))
      } else {
        for (const id of legacyIds) {
          const guide = skill(`style/${id}`)
          assert.equal(guide.id, id)
          assert.ok(guide.guide)
          assert.equal(Object.hasOwn(guide, 'previews'), false)
          assert.deepEqual((await host('live_canvas_style_context', { style_id: id })).palette, guide.palette)
        }
        const draft = await host('create_live_canvas_draft', { style_id: 'penx-blueprint', style_platform: 'mobile', open_files: [] })
        assert.equal(JSON.parse(readFileSync(draft.file, 'utf8')).children[0].id, 'blueprint-mobile')
      }
    })
  }

  await t.test('empty HOME lists zero styles and keeps the two shipped design systems', async () => {
    await check(env)
    await withMcp(env, async skill => {
      const result = await skill({ name: 'templates' })
      assert.deepEqual(result.styles, [])
      assert.equal(result.total, 0)
      assert.equal(result.nextOffset, null)
      assert.equal(result.libraries.length, 2)
    })
  })
  const cacheBase = process.platform === 'darwin' ? 'Library/Application Support/PenX' : '.penx'
  const cache = join(home, cacheBase, 'import-engine')
  const orphan = join(cache, 'out/editor/images/styles/web/swiss-type-atlas-web.webp')
  mkdirSync(dirname(orphan), { recursive: true })
  copyFileSync(webp(runtime, 'web'), orphan)
  await t.test('a preview without a catalog entry does not appear as a style', () => check(env))
  writeEngine(cache, runtime, 'cached')
  await t.test('existing shared cache alongside bundled resources', () => check(env, 'cached'))
  const configured = join(work, 'configured engine')
  writeEngine(configured, runtime, 'configured')
  const configuredEnv = { ...env, PENX_IMPORT_ENGINE_DIR: configured }
  await t.test('explicit engine takes precedence over the shared cache', () => check(configuredEnv, 'configured'))

  await t.test('MCP indexes style rows without previews and paginates long guides losslessly', async () => {
    const engine = join(work, 'long style fixture')
    const guide = 'A large guide with emoji 🚀, 中文, and "quotes".\n'.repeat(420).trim()
    writeEngine(engine, runtime, 'Configured', { extraCount: 58, guide })
    const environment = { ...env, PENX_IMPORT_ENGINE_DIR: engine }
    const cli = (...args) => JSON.parse(run(process.execPath, [launcher, 'skill', ...args], environment))
    assert.deepEqual(cli('templates', '--query', 'catAlog-fixture', '--limit', '1').styles.map(row => row.id), [styleId])
    assert.throws(() => cli('templates', '--limit', 'bad'), /(?:limit|integer)/u)
    assert.throws(() => cli('templates', '--query', ''), /query must be a non-empty string/u)
    assert.equal(cli(`style/${styleId}`, '--section', 'guide', '--offset', '20').offset, 20)
    assert.equal(cli(`style/${styleId}`, '--detail', 'full').guide, guide)
    await withMcp(environment, async (skill, raw) => {
      const first = await skill({ name: 'templates' })
      assert.equal(first.styles.length, 20)
      assert.equal(first.total, 62)
      assert.equal(first.nextOffset, 20)
      const keys = ['id', 'name', 'primaryColor', 'style']
      assert.ok(first.styles.every(row => JSON.stringify(Object.keys(row).sort()) === JSON.stringify(keys)))
      const query = { name: 'templates', query: '  fiXtURE  #1277ab  CATALOG-fixture ' }
      const match = await skill(query)
      assert.deepEqual(match.styles, [{ id: styleId, name: 'Configured', style: 'Fixture', primaryColor: '#1277AB' }])
      assert.equal(match.total, 1)
      assert.equal(match.nextOffset, null)
      assert.deepEqual(Object.keys(match).sort(), ['nextOffset', 'offset', 'styles', 'total'])
      const dark = (await skill({ name: 'templates', query: '深色高对比' })).styles[0]
      assert.equal(dark.id, 'product-data-grid-amber-night')
      assert.equal((await skill({ name: `style/${dark.id}` })).appearance, 'dark')
      assert.equal((await skill({ ...query, offset: 1 })).styles.length, 0)
      assert.equal((await skill({ name: 'templates', query: 'Fixture nonexistent' })).total, 0)
      assert.equal((await skill({ name: 'templates', query: 'Fixture 简洁信息页' })).styles[0].id, featuredIds[0])
      assert.equal((await raw({ name: 'templates', limit: '1' })).isError, true)
      assert.equal((await raw({ name: 'templates', query: 100 })).isError, true)
      const seen = []
      let offset = 0
      do {
        const page = await skill({ name: 'templates', offset, limit: 50 })
        assert.equal(page.offset, offset)
        assert.equal(page.total, first.total)
        assert.ok(page.styles.length < 50, 'serialized budget must shorten the requested page')
        assert.ok(page.styles.every(row => Object.keys(row).length === 4))
        if (offset > 0) {
          assert.equal(page.fileRoots, undefined)
          assert.deepEqual(page.resourcesRead, { name: 'templates', limit: 1 })
        }
        seen.push(...page.styles.map(row => row.id))
        offset = page.nextOffset
      } while (offset !== null)
      const discovered = await skill({ name: null })
      assert.deepEqual(seen, discovered.styles)
      assert.equal(discovered.formatGuide, null)
      assert.match((await raw({ name: 'guide/format' })).content[0].text, /does not bundle a \.pen format guide/)

      const name = `style/${styleId}`
      const summary = await skill({ name })
      assert.equal(summary.guideLength, guide.length)
      assert.equal(summary.params.headings, 'Inter')
      assert.equal(summary.palette['accent.primary'], '#1277AB')
      assert.equal(summary.radius['rounded.md'], 10)
      assert.ok(guide.startsWith(summary.guidePreview))
      assert.equal(summary.previews, undefined)
      const full = await skill(summary.fullRead, false)
      assert.equal(full.guide, guide)
      await withBridge(environment, async host => {
        assert.deepEqual(full, await host('live_canvas_style_context', { style_id: styleId }))
      })
      offset = 0
      let reconstructed = ''
      do {
        const page = await skill({ ...summary.guideRead, offset })
        assert.equal(page.offset, offset)
        assert.equal(page.total, guide.length)
        assert.doesNotMatch(page.guide, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
        reconstructed += page.guide
        offset = page.nextOffset
      } while (offset !== null)
      assert.equal(reconstructed, guide)
    })
  })

  const asset = 'out/editor/assets/index.js'
  const fixture = join(configured, asset)
  await t.test('in-process reads follow replacements, in-place edits and repairs with the same mtime', async () => {
    const original = readFileSync(fixture, 'utf8')
    const fixedTime = 1_700_000_000
    const update = (source, atomic = false) => {
      const path = atomic ? fixture + '.next' : fixture
      writeFileSync(path, source)
      utimesSync(path, fixedTime, fixedTime)
      if (atomic) renameSync(path, fixture)
    }
    update(original)
    await withBridge(configuredEnv, async host => {
      const names = async () => (await host('list_live_canvas_styles')).styles.map(row => row.name)
      const checkNames = async marker => assert.deepEqual(await names(), Array(4).fill(marker))
      await checkNames('configured')
      update(original.replaceAll('"configured"', '"CONFIGURED"'), true)
      await checkNames('CONFIGURED')
      update(original.replaceAll('"configured"', '"Configured"'))
      await Promise.all(Array.from({ length: 6 }, () => checkNames('Configured')))
      update(original.replaceAll('"configured"', '"\\q"'))
      assert.deepEqual(await names(), [])
      assert.equal((await host('live_canvas_style_context', { style_id: 'penx-signal' })).id, 'penx-signal')
      update(original)
      await checkNames('configured')
      // A different engine can have the verified build's byte length and its rows elsewhere.
      const sameSize = Buffer.alloc(11_105_173, ' ')
      Buffer.from(original).copy(sameSize)
      update(sameSize)
      await checkNames('configured')
    })
  })

  const native = [process.env.PENX_IMPORT_ENGINE_DIR, fileURLToPath(new URL('../../asar-out', import.meta.url)),
    process.env.PENX_IMPORT_CACHE_DIR, join(homedir(), cacheBase, 'import-engine')].find(dir => dir && existsSync(join(dir, asset)))
  await t.test('native catalog and all style contexts match a full parse of the installed engine', {
    skip: !native && 'requires a local Pencil engine',
  }, async nativeTest => {
    const engine = join(work, 'native comparison')
    const index = join(engine, asset)
    mkdirSync(dirname(index), { recursive: true })
    copyFileSync(join(native, asset), index)
    const digest = createHash('sha256').update(readFileSync(index)).digest('hex')
    const environment = { ...env, PENX_IMPORT_ENGINE_DIR: engine, PENX_IMPORT_CACHE_DIR: native }
    await withBridge(environment, async host => {
      const capture = async () => {
        const { styles } = await host('list_live_canvas_styles')
        const contexts = []
        for (const { id } of styles) contexts.push(await host('live_canvas_style_context', { style_id: id }))
        return { styles, contexts }
      }
      const expected = await capture()
      if (digest === 'af3d8e3223f12151ab74546592ea10a854c2efc8c3db3ce6d61b66020e2a522a') assert.equal(expected.styles.length, 88)
      // Appending whitespace selects the complete parser while preserving every catalog value.
      appendFileSync(index, '\n')
      assert.deepEqual(await capture(), expected)
      await withMcp(environment, async (skill, raw) => {
        const all = []
        const pageLengths = []
        let offset = 0
        do {
          const args = { name: 'templates', offset }
          const page = await skill(args)
          pageLengths.push((await raw(args)).content[0].text.length)
          assert.equal(page.total, expected.styles.length)
          assert.ok(page.styles.length <= 20)
          all.push(...page.styles)
          offset = page.nextOffset
        } while (offset !== null)
        assert.deepEqual(all, expected.contexts.map(({ id, name, style, palette }) => ({
          id, name, style, primaryColor: palette?.['accent.primary'] ?? null,
        })))
        assert.ok(all.some(row => row.primaryColor), 'native style summaries should include real primary colors')
        nativeTest.diagnostic(`${all.length} native style rows across ${pageLengths.length} pages (${pageLengths.join(', ')} UTF-16 code units)`)
        const long = expected.contexts.find(entry => entry.guide?.length > 8192)
        if (long) {
          const name = `style/${long.id}`
          const summary = await skill({ name })
          const section = await skill(summary.guideRead)
          assert.ok(long.guide.startsWith(section.guide))
          nativeTest.diagnostic(`${long.id}: ${long.guide.length} UTF-16 code units of guide text, ${(await raw({ name })).content[0].text.length} in the default response`)
        }
      })
    })
  })
})
