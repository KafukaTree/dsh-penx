import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

export function windowsAbsolutePath(file: string) {
  const path = file.replaceAll('/', '\\')
  // Accept normal drive and UNC paths. Exclude devices and NTFS alternate streams.
  const volume = /^(?:[a-z]:\\|\\\\[^\\.?][^\\]*\\[^\\]+(?:\\|$))/i.exec(path)?.[0]
  if (!volume || path.slice(volume.length).split('\\').some(part => {
    if (part === '.' || part === '..') return false
    return /[:<>"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part)
      || /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)
  }) || /[:<>"|?*\x00-\x1f]/.test(volume.replace(/^[a-z]:/i, ''))) return null
  return win32.normalize(path)
}

export function windowsAssetPath(raw: string) {
  const path = /^file:/i.test(raw) ? fileURLToPath(raw, { windows: true }) : raw
  return windowsAbsolutePath(path.replace(/^\/(?=[a-z]:[\\/])/i, ''))
}

export function runWindowsPowerShell(script: string, options: { timeout: number; signal?: AbortSignal; folder?: string }) {
  const { timeout, signal, folder } = options
  const root = windowsAbsolutePath(process.env.SystemRoot ?? '')
  if (!root || !/^[a-z]:\\/i.test(root)) throw new Error('Windows SystemRoot is unavailable.')
  const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // This system executable needs its own cmdlets even if the caller runs PowerShell 7.
  const command = "$ErrorActionPreference = 'Stop'\n$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" + script
  return runFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    timeout, signal, windowsHide: true, env: { ...process.env, PENX_NATIVE_PATH: folder },
  })
}
