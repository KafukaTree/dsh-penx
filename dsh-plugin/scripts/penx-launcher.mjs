#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { constants } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundledRuntime } from './runtime-paths.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const [command, ...args] = process.argv.slice(2)

async function launch(script, args) {
  if (process.platform !== 'win32' && typeof process.execve === 'function') {
    process.execve(process.execPath, [process.execPath, script, ...args], process.env)
    return
  }
  const child = spawn(process.execPath, [script, ...args], {
    env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
    stdio: 'inherit', windowsHide: true,
  })
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
  let interrupted
  const forward = signal => {
    interrupted ??= signal
    child.kill(signal === 'SIGBREAK' ? 'SIGTERM' : signal)
  }
  for (const signal of signals) process.on(signal, forward)
  try {
    const [code, signal] = await once(child, 'exit')
    const terminated = interrupted ?? signal
    process.exitCode = terminated ? 128 + constants.signals[terminated] : code ?? 1
  } finally {
    for (const signal of signals) process.off(signal, forward)
  }
}

try {
  const runtimeRoot = bundledRuntime(packageRoot)?.root ?? resolve(packageRoot, '..')
  if (command !== 'doctor' && !existsSync(join(runtimeRoot, 'penx_live.html'))) throw new Error('runtime is missing. Install the release tarball.')
  if (command === 'setup' || command === 'runtime-path') {
    if (args.length) throw new Error(`usage: dsh-penx ${command}`)
    console.log(command === 'setup' ? `PenX runtime ready at ${runtimeRoot}` : runtimeRoot)
  } else {
    const entry = command === 'mcp' || command === 'bridge' ? `${command}.js` : 'cli.js'
    const script = join(packageRoot, 'lib', entry)
    if (!existsSync(script)) throw new Error(`Bundled entry ${entry} is missing.`)
    if (command === 'mcp' && args.length) throw new Error('usage: dsh-penx mcp')
    const flags = entry === 'cli.js' ? process.argv.slice(2) : args
    await launch(script, [runtimeRoot, ...flags])
  }
} catch (error) {
  console.error(`dsh-penx: ${error.message}`)
  process.exitCode = 1
}
