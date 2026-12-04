import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { importPageState } from './page-state'
import { errorCode, isSnapshot } from '../mcp-document'

interface DevSourceModule {
  describePageSource(file: string): Promise<{ states: string[] }>
  requestPageState(file: string, state?: string): Promise<unknown>
}

async function adapter(root: string, sourceFile: string): Promise<DevSourceModule> {
  if (!isAbsolute(sourceFile) || !sourceFile.endsWith('.penx-source.json')) {
    throw new Error('Use the absolute .penx-source.json path published by the development app.')
  }
  return import(pathToFileURL(join(root, 'pen-import/dev-source.mjs')).href)
}

export async function describeDevSource(root: string, sourceFile: string) {
  return (await adapter(root, sourceFile)).describePageSource(sourceFile)
}

export async function importDevState(root: string, sourceFile: string, state: string | undefined, out: string, expectedText?: string, signal?: AbortSignal) {
  // Reject known destination conflicts before asking the app to switch its UI.
  if (!out.toLowerCase().endsWith('.pen') || isSnapshot(out)) throw new Error('Choose an unused, editable .pen output path.')
  if (await lstat(out).catch(error => { if (errorCode(error) !== 'ENOENT') throw error })) throw new Error('Board already exists. Choose another output path.')
  const module = await adapter(root, sourceFile)
  signal?.throwIfAborted()
  const envelope = await module.requestPageState(sourceFile, state)
  signal?.throwIfAborted()
  const dir = await mkdtemp(join(tmpdir(), 'penx-dev-state-'))
  try {
    const captureFile = join(dir, 'state.penx-capture.json')
    await writeFile(captureFile, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' })
    return { ...await importPageState(root, { captureFile, out, expectedText, signal }), source: 'development_app', state: state ?? null }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
