/** Filesystem path handling for .pen files and the PenX state directory. */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { windowsAbsolutePath } from '../windows'
import { BridgeError, errorCode } from './errors'

export function canonicalPath(file: string, links = 0): string {
  try {
    return process.platform === 'win32' ? realpathSync.native(file) : realpathSync(file)
  } catch (error) {
    const parent = dirname(file)
    if (errorCode(error) !== 'ENOENT' || file === parent || links > 40) throw error
    if (exists(file)) {
      const target = readlinkSync(file)
      return canonicalPath(isAbsolute(target) ? target : `${parent}${sep}${target}`, links + 1)
    }
    return join(canonicalPath(parent, links), basename(file))
  }
}

export function exists(file: string): boolean {
  try { lstatSync(file); return true }
  catch (error) { if (errorCode(error) === 'ENOENT') return false; throw error }
}

export function penPath(path: unknown): string {
  if (typeof path === 'string') {
    const expanded = path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))
      ? join(homedir(), path.slice(2)) : path
    const absolute = process.platform === 'win32' ? windowsAbsolutePath(expanded) : expanded
    if (absolute && isAbsolute(absolute) && !absolute.includes('\0') && extname(expanded).toLowerCase() === '.pen') {
      return canonicalPath(absolute)
    }
  }
  throw new BridgeError(400, 'Use the absolute path of the requested .pen file.')
}

export function componentExportLabel(file: string) {
  const suffix = '.components'
  // Leave room for nextDraftPath's numeric suffix on filesystems with a
  // 255-byte filename limit. Keep each Unicode code point intact.
  let remaining = 255 - suffix.length - ` ${Number.MAX_SAFE_INTEGER}`.length
  let label = ''
  for (const char of basename(file, extname(file))) {
    remaining -= Buffer.byteLength(char)
    if (remaining < 0) break
    label += char
  }
  return label + suffix
}

export function workspaceState() {
  const home = homedir()
  const legacy = join(home, 'Library', 'Application Support', 'PenX')
  const configured = process.env.PENX_WORKSPACE_STATE_DIR
  if (configured !== undefined) return canonicalPath(resolve(configured))
  if (process.platform === 'darwin' || exists(legacy)) return canonicalPath(legacy)
  if (process.platform === 'win32') {
    const appData = process.env.LOCALAPPDATA
    return canonicalPath(join(appData && windowsAbsolutePath(appData) || join(home, 'AppData', 'Local'), 'PenX'))
  }
  const stateHome = process.env.XDG_STATE_HOME
  return canonicalPath(join(stateHome && isAbsolute(stateHome) ? stateHome : join(home, '.local', 'state'), 'penx'))
}

export const validViewField = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,128}$/.test(value)
