import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function pencilDirectories(root: string): string[] {
  const state = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'PenX') : join(homedir(), '.penx')
  const candidates = [
    process.env.PENX_IMPORT_ENGINE_DIR,
    join(root, 'asar-out'),
    join(root, '..', 'asar-out'),
    process.env.PENX_IMPORT_CACHE_DIR || join(state, 'import-engine'),
  ]
  return [...new Set(candidates.filter((path): path is string => Boolean(path)).map(path => resolve(path)))]
}

/** Locate an individual asset even when an extracted Pencil directory contains only part of the catalog. */
export function pencilAsset(root: string, relative: string): string | undefined {
  for (const dir of pencilDirectories(root)) {
    const path = join(dir, 'out', relative)
    try { if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path }
    catch { /* An inaccessible optional directory does not hide the next source. */ }
  }
}
