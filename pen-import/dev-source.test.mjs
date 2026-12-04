import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdtemp, readFile, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { describePageSource, requestPageState, startPageSource } from './dev-source.mjs'

const envelope = title => ({ format: 'penx-page-capture', version: 1, title, payload: { version: 1 } })

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'penx-source-test-'))
  const file = join(dir, 'demo.penx-source.json')
  const owner = await startPageSource({ sourceFile: file, capture: () => envelope('current'), ...options })
  t.after(async () => { await owner.close(); await rmdir(dir) })
  return { dir, file, owner }
}

// Use an independent process with the same contract a development app uses.
if (process.argv[2] === '--client') {
  try {
    process.send(await requestPageState(process.argv[3], 'settings'))
  } finally {
    process.disconnect()
  }
} else {
  test('capture current UI and two named states, including from another process', async t => {
    let title = 'current'
    const { file, owner } = await fixture(t, {
      capture: () => envelope(title),
      states: { settings: async () => { title = 'settings' }, editor: async () => { title = 'editor' } },
    })
    assert.deepEqual(await describePageSource(file), { states: ['settings', 'editor'] })
    assert.deepEqual(await requestPageState(file), envelope('current'))
    const child = fork(fileURLToPath(import.meta.url), ['--client', file], { execArgv: [] })
    const [message, [code, signal]] = await Promise.all([once(child, 'message'), once(child, 'exit')])
    assert.equal(code, 0)
    assert.equal(signal, null)
    assert.deepEqual(message[0], envelope('settings'))
    assert.deepEqual(await requestPageState(file, 'editor'), envelope('editor'))
    assert.deepEqual(await requestPageState(file), envelope('editor'))
    await Promise.all([owner.close(), owner.close()])
    await assert.rejects(describePageSource(file), /unavailable/i)
    await assert.rejects(stat(file), { code: 'ENOENT' })
  })

  test('reject unknown names and callback failures, then accept a new capture', async t => {
    let count = 0
    const { file } = await fixture(t, {
      states: { offline: () => { throw new Error('internal UI error') } },
      capture: () => { if (++count === 1) throw new Error('internal capture error'); return envelope('recovered') },
    })
    await assert.rejects(requestPageState(file, 'toString'), /unknown page state/i)
    await assert.rejects(requestPageState(file, 'open/settings'), /invalid page state name/i)
    await assert.rejects(requestPageState(file, 'offline'), /could not prepare or capture/i)
    assert.equal(count, 0)
    await assert.rejects(requestPageState(file), /could not prepare or capture/i)
    assert.deepEqual(await requestPageState(file), envelope('recovered'))
  })

  test('reject competing captures throughout an asynchronous state change', async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    let captures = 0
    const { file } = await fixture(t, {
      states: { wait: async () => { started.resolve(); await release.promise } },
      capture: () => { captures++; return envelope('ready') },
    })
    const pending = requestPageState(file, 'wait')
    try {
      await started.promise
      assert.deepEqual(await describePageSource(file), { states: ['wait'] })
      await assert.rejects(requestPageState(file), /busy/i)
      assert.equal(captures, 0)
    } finally { release.resolve(); await pending }
    assert.equal(captures, 1)
  })

  test('rendezvous is private, create-only and bound to its exact source file path', async t => {
    const { file, dir } = await fixture(t)
    assert.equal((await stat(file)).mode & 0o077, 0)
    const original = await readFile(file)
    await assert.rejects(startPageSource({ sourceFile: file, capture: () => envelope('other') }), /already exists/i)
    assert.deepEqual(await readFile(file), original)
    const copied = join(dir, 'copy.penx-source.json')
    await copyFile(file, copied)
    try { await assert.rejects(describePageSource(copied), /unavailable/i) } finally { await unlink(copied) }
    await symlink(file, copied)
    try { await assert.rejects(describePageSource(copied), /unavailable/i) } finally { await unlink(copied) }
    await chmod(file, 0o644)
    try { await assert.rejects(describePageSource(file), /unavailable/i) } finally { await chmod(file, 0o600) }
  })

  test('leave a replacement descriptor untouched when the original owner closes', async t => {
    const { file, dir, owner } = await fixture(t)
    const old = join(dir, 'moved.json')
    await rename(file, old)
    await writeFile(file, 'replacement', { flag: 'wx', mode: 0o600 })
    try {
      await owner.close()
      assert.equal(await readFile(file, 'utf8'), 'replacement')
      await unlink(file)
      await rename(old, file)
      await assert.rejects(requestPageState(file), /unavailable/i)
    } finally {
      await unlink(file).catch(() => {})
      await unlink(old).catch(() => {})
    }
  })
}
