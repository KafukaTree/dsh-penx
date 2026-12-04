import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const script = fileURLToPath(import.meta.url)
if (process.argv[2] === '--worker') {
  const [, , , bundle, board, revision] = process.argv
  const { commitDesign, withStorageLock } = await import(pathToFileURL(bundle))
  if (revision === 'lock') {
    await withStorageLock(async () => {
      process.stdout.write('locked\n')
      await new Promise(resolve => setTimeout(resolve, 30_000))
    })
  } else {
    try {
      await commitDesign(board, { children: [], changes: process.pid }, { expectedRevision: revision })
      process.stdout.write('saved\n')
    } catch (error) {
      if (error.code !== 'revision_conflict') throw error
      process.stdout.write('revision_conflict\n')
    }
  }
} else test('PenX storage and native paths', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'penx-portable-'))
  const bundle = join(root, 'penx.mjs')
  t.after(() => rm(root, { recursive: true, force: true }))
  await build({
    stdin: {
      contents: `
        export * from './src/design-storage.ts'
        export { designPath, historyInfo, isSnapshot, openSavedFile, loadSnapshot } from './src/mcp-document.ts'
        export { LiveCanvas } from './src/host/canvas.ts'
        export { Registry } from './src/host/registry.ts'
        export * from './src/windows.ts'
      `,
      resolveDir: dirname(dirname(script)),
    },
    bundle: true, platform: 'node', format: 'esm', outfile: bundle,
  })
  const { commitDesign, readDesign, historyInfo, isSnapshot, loadSnapshot, designPath, openSavedFile,
    LiveCanvas, Registry, windowsAbsolutePath, windowsAssetPath } = await import(pathToFileURL(bundle))

  function spawnWorker(board, revision) {
    const child = spawn(process.execPath, [script, '--worker', bundle, board, revision], { stdio: ['ignore', 'pipe', 'inherit'] })
    const lines = createInterface({ input: child.stdout })
    const first = Promise.race([once(lines, 'line').then(([line]) => line), once(child, 'exit').then(() => '')])
    return { child, first, done: once(child, 'exit') }
  }

  await t.test('atomic create, concurrent edits, retained history, and lock recovery after exit', async () => {
    const board = join(root, '台板 #1.pen')
    const base = await commitDesign(board, { children: [] }, { createOnly: true, trackHistory: true })
    await assert.rejects(commitDesign(board, { children: [] }, { createOnly: true }), /already exists/)
    assert.equal((await designPath(board)).file, board)
    const a = spawnWorker(board, base.revision)
    const b = spawnWorker(board, base.revision)
    assert.deepEqual((await Promise.all([a.first, b.first])).sort(), ['revision_conflict', 'saved'])
    for (const worker of [a, b]) assert.deepEqual(await worker.done, [0, null])
    const updated = await readDesign(board)
    assert.notEqual(updated.revision, base.revision)
    const history = await historyInfo(board)
    assert.deepEqual(history.versions.map(version => version.revision), [base.revision])
    assert.equal((await loadSnapshot(board, base.revision)).revision, base.revision)
    assert.equal(isSnapshot(history.versions[0].file), true)
    await assert.rejects(commitDesign(history.versions[0].file, {}, { createOnly: true }), /read-only/)

    const stopped = spawnWorker(board, 'lock')
    try { assert.equal(await stopped.first, 'locked') }
    finally { stopped.child.kill('SIGKILL'); await stopped.done }
    const last = await commitDesign(board, { children: [], recovered: true }, { expectedRevision: updated.revision })
    assert.equal((await readDesign(board)).revision, last.revision)
  })

  await t.test('Windows drive and UNC paths and file URL encodings', () => {
    assert.equal(windowsAbsolutePath('C:/Dsh/abc.PEN'), 'C:\\Dsh\\abc.PEN')
    assert.equal(windowsAbsolutePath('\\\\designs\\team\\abc.pen'), '\\\\designs\\team\\abc.pen')
    assert.equal(windowsAssetPath('file:///C:/Boards/%E6%9D%BF%20%23.png'), 'C:\\Boards\\板 #.png')
    assert.equal(windowsAssetPath('/C:/Boards/asset.png'), 'C:\\Boards\\asset.png')
    assert.equal(windowsAssetPath('file://designs/team/image%25.png'), '\\\\designs\\team\\image%.png')
    for (const invalid of ['/board.pen', 'C:board.pen', '\\board.pen', 'C:\\NUL.pen', 'C:\\file.pen:stream', '\\\\?\\C:\\file.pen']) {
      assert.equal(windowsAbsolutePath(invalid), null)
    }
    assert.throws(() => windowsAssetPath('file:///C:/Boards/%2Fetc.png'))
  })

  await t.test('editor reads a local file URL and refuses an asset outside the board folder', async () => {
    const folder = join(root, 'asset parent')
    await mkdir(folder)
    const file = join(folder, 'board.pen')
    await writeFile(file, '{"children":[]}')
    const asset = join(folder, '图 #%.png')
    await writeFile(asset, 'image')
    const canvas = new LiveCanvas(file)
    await canvas.receive({ action: 'load', client: 'test' })
    assert.equal(await canvas.receive({ action: 'read-asset', client: 'test', path: pathToFileURL(asset).href }), Buffer.from('image').toString('base64'))
    await assert.rejects(canvas.receive({ action: 'read-asset', client: 'test', path: pathToFileURL(join(root, 'outside.png')).href }), /design folder/)
  })

  await t.test('Windows registry stays process-local with no POSIX relay configuration', async () => {
    const platform = process.platform
    const runtimeDir = process.env.PENX_LIVE_RUNTIME_DIR
    Object.defineProperty(process, 'platform', { value: 'win32' })
    process.env.PENX_LIVE_RUNTIME_DIR = 'invalid-relative-relay-directory'
    const registry = new Registry()
    const separate = new Registry()
    try {
      const file = join(root, 'workspace.pen')
      const canvas = new LiveCanvas(file)
      canvas.setPanel(true)
      await registry.register(canvas)
      assert.equal((await registry.routes())[0].canvas, canvas)
      assert.deepEqual(await separate.routes(), [])
      await registry.pollWorkspace('view', 'owner-token', [], null, null, false)
      assert.equal((await registry.workspaces())[0].viewId, 'view')
      assert.deepEqual(await separate.workspaces(), [])
      assert.equal(await registry.openFiles('view', [file]), true)
      assert.deepEqual(await registry.pollWorkspace('view', 'owner-token', [], null, null, false), [file])
      await assert.rejects(registry.pollWorkspace('view', 'other-token', [], null, null, false), /another session/)
      await assert.rejects(separate.select(), /current bridge process/)
    } finally {
      await registry.close()
      await separate.close()
      if (runtimeDir === undefined) delete process.env.PENX_LIVE_RUNTIME_DIR
      else process.env.PENX_LIVE_RUNTIME_DIR = runtimeDir
      Object.defineProperty(process, 'platform', { value: platform })
    }
  })

  await t.test('Windows path checks refuse redirected history and recognize case-insensitive snapshots', async () => {
    const work = join(root, 'history-test')
    await mkdir(work)
    const file = join(work, 'regular.pen')
    const alias = join(work, 'alias.pen')
    const history = join(work, '.penx-history')
    const outsideHistory = join(root, 'outside-history')
    await writeFile(file, '{}')
    const platform = process.platform
    if (platform !== 'win32') await symlink(file, alias)
    await mkdir(outsideHistory)
    await mkdir(join(outsideHistory, 'regular.pen'))
    await symlink(outsideHistory, history, platform === 'win32' ? 'junction' : 'dir')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      if (platform !== 'win32') await assert.rejects(openSavedFile(alias, true), /not a regular file/)
      const source = await openSavedFile(file, true)
      try { assert.equal(await source.readFile('utf8'), await readFile(file, 'utf8')) }
      finally { await source.close() }
      assert.equal(isSnapshot(join(root, '.PENX-HISTORY', 'board.PEN', 'A'.repeat(64) + '.PEN')), true)
      await assert.rejects(loadSnapshot(file, 'a'.repeat(64)), /must be local/)
    } finally { Object.defineProperty(process, 'platform', { value: platform }) }
  })
})
