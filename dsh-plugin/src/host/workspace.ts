import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { readDesign, withStorageLock } from '../design-storage'
import { previewVersion } from '../render/thumbnail'
import { isObject, parseExactDocument, pythonTruthy, requireUniqueKeys, verifyHistoryDirectory, type JsonObject } from '../mcp-document'
import { runWindowsPowerShell, windowsAbsolutePath } from '../windows'
import { BridgeError, canonicalPath, errorCode, exists, historyFolder, identifier, isSnapshot, MAX_OPEN_FILES, penPath, workspaceState } from './shared'

const runFile = promisify(execFile)
const recentLimit = 40
const draftDirectory = () => join(workspaceState(), 'Drafts')
const recentPath = () => join(workspaceState(), 'recent.json')
const unavailable = () => ({ state: 'unavailable' as const })
const isLibrary = (file: string) => file.toLowerCase().endsWith('.lib.pen')

async function directory(file: string) { return stat(file).then(info => info.isDirectory(), () => false) }

export async function recentIndex(): Promise<Map<string, number>> {
  try {
    const value: unknown = JSON.parse(await readFile(recentPath(), 'utf8'))
    return new Map(isObject(value) ? Object.entries(value).filter((entry): entry is [string, number] => Number.isInteger(entry[1])) : [])
  } catch { return new Map() }
}

async function saveRecent(index: Map<string, number>) {
  const file = recentPath()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const stage = join(dirname(file), `.recent-${identifier()}`)
  const entries = [...index].sort((a, b) => b[1] - a[1])
    .filter(([file], position) => position < recentLimit || isLibrary(file))
  await writeFile(stage, JSON.stringify(Object.fromEntries(entries)), { flag: 'wx', mode: 0o600 })
  try { await rename(stage, file) }
  catch (error) { await unlink(stage).catch(() => {}); throw error }
}

export function rememberRecent(file: string) {
  return withStorageLock(async () => {
    const index = await recentIndex()
    const now = Date.now()
    if (now - (index.get(file) ?? 0) < 1_000) return
    index.set(file, now)
    await saveRecent(index)
  })
}

export function removeRecent(file: string) {
  return withStorageLock(async () => {
    const index = await recentIndex()
    if (index.delete(file)) await saveRecent(index)
    return { ok: true }
  })
}

export function filesRequested(paths: string[]) {
  const files = [...new Set(paths.map(penPath))]
  if (!files.length || files.length > MAX_OPEN_FILES) throw new BridgeError(400, `请选择 1–${MAX_OPEN_FILES} 个 .pen 文件。`)
  return files
}

export function openCapacity(files: string[], extra = 1) {
  if (new Set(files).size + extra > MAX_OPEN_FILES) throw new BridgeError(400, `最多可打开 ${MAX_OPEN_FILES} 个画板。请先关闭一个文件标签。`)
}

export async function homeDocuments() {
  const drafts = draftDirectory()
  const index = await recentIndex()
  const names = await readdir(drafts).catch(error => { if (errorCode(error) === 'ENOENT') return []; throw error })
  const files = new Set([...index.keys(), ...names.filter(name => extname(name).toLowerCase() === '.pen').map(name => join(drafts, name))])
  const entries = (await Promise.all([...files].map(async file => {
    const info = await stat(file, { bigint: true }).catch(() => null)
    if (!info?.isFile()) return null
    const draft = dirname(file) === drafts
    if (draft && info.size <= 4_096n) {
      const document = await readDesign(file).catch(() => null)
      if (document && !['children', 'variables', 'themes', 'imports'].some(key => pythonTruthy(document.data[key]))) return null
    }
    return { file, name: basename(file), folder: draft ? 'PenX 草稿' : basename(dirname(file)), draft,
      openedAt: index.get(file) ?? 0, previewVersion: await previewVersion(join(workspaceState(), 'thumbs'), file, info), createdAt: Math.round(Number(info.birthtimeNs || info.mtimeNs) / 1e6),
      savedAt: Math.round(Number(info.mtimeNs) / 1e6) }
  }))).filter(entry => entry !== null)
  entries.sort((a, b) => (b.openedAt || b.savedAt) - (a.openedAt || a.savedAt))
  return {
    recent: entries.filter(entry => entry.openedAt !== 0).slice(0, recentLimit),
    drafts: entries.filter(entry => entry.draft),
    libraries: entries.filter(entry => isLibrary(entry.file)),
  }
}

export async function nextDraftPath(folder = draftDirectory(), label = '未命名', taken = new Set<string>(), suffix = '.pen') {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  for (let number = 1; ; number++) {
    const file = join(folder, `${label}${number === 1 ? '' : ` ${number}`}${suffix}`)
    if (!taken.has(file) && !exists(file)) return file
  }
}

export async function managedBoard(raw: string, index: Map<string, number>) {
  const windows = process.platform === 'win32'
  if (!(windows ? windowsAbsolutePath(raw) : isAbsolute(raw)) || raw.split(windows ? /[\\/]/ : '/').includes('..')
    || raw.includes('\0') || extname(raw).toLowerCase() !== '.pen') {
    throw new BridgeError(400, '请使用家园列表中的绝对 .pen 路径，不要包含 ..。')
  }
  const info = await lstat(raw).catch(() => null)
  if (!info?.isFile()) throw new BridgeError(400, '找不到可管理的 .pen 画板。')
  const source = canonicalPath(raw)
  if (extname(source).toLowerCase() !== '.pen' || isSnapshot(source)) throw new BridgeError(400, '找不到可管理的 .pen 画板。')
  const drafts = draftDirectory()
  if (dirname(source) !== drafts && (dirname(raw) === drafts || !index.has(source))) {
    throw new BridgeError(400, '这份画板不在 PenX 最近使用或草稿中。')
  }
  return source
}

function boardName(raw: string, managed: boolean, suffix = '.pen') {
  const name = raw.trim()
  if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new BridgeError(400, '请输入文件名，不要包含路径。')
  if (managed && !['', '.pen'].includes(extname(name).toLowerCase())) throw new BridgeError(400, `文件名只能以 ${suffix} 结尾。`)
  const stem = name.replace(/\.pen$/iu, '')
  const final = name.toLowerCase().endsWith(suffix) ? name : stem + suffix
  if (final.toLowerCase() === suffix) throw new BridgeError(400, `请输入 ${suffix} 前面的文件名。`)
  if (process.platform === 'win32' && !windowsAbsolutePath(`C:\\${final}`)) throw new BridgeError(400, '请输入有效的 Windows 文件名。')
  if (Buffer.byteLength(final) > 255) throw new BridgeError(400, '文件名过长。')
  return final
}

export function duplicateBoard(file: string, name?: string) {
  return withStorageLock(async () => {
    const index = await recentIndex()
    const source = await managedBoard(file, index)
    const suffix = isLibrary(source) ? '.lib.pen' : '.pen'
    const stem = basename(source).slice(0, -suffix.length)
    const target = name === undefined ? await nextDraftPath(dirname(source), stem + ' copy', undefined, suffix)
      : join(dirname(source), boardName(name, true, suffix))
    const stage = join(dirname(source), `.duplicate-${identifier()}`)
    try {
      const { raw, mode } = await readDesign(source)
      const doc = parseExactDocument(raw)
      requireUniqueKeys(doc)
      doc.data.fileToken = randomUUID()
      await writeFile(stage, JSON.stringify(doc.data), { flag: 'wx', mode })
      await link(stage, target)
    } finally {
      await unlink(stage).catch(error => { if (errorCode(error) !== 'ENOENT') throw error })
    }
    try {
      index.set(target, Date.now())
      await saveRecent(index)
    } catch (error) { await unlink(target); throw error }
    return { file: target }
  })
}

export function renameBoard(file: string, name: string, managed: boolean, openFiles: () => Promise<Set<string>>) {
  return withStorageLock(async () => {
    const index = await recentIndex()
    const source = managed ? await managedBoard(file, index) : penPath(file)
    const target = join(dirname(source), boardName(name, managed, isLibrary(source) ? '.lib.pen' : '.pen'))
    if (isSnapshot(source)) throw new BridgeError(400, '这个文件名或版本不能重命名。')
    if (source === target) return { file: source }
    if (!index.has(source) && dirname(source) !== draftDirectory()) throw new BridgeError(400, '这份文件不在最近使用或草稿中。')
    if ((await openFiles()).has(source)) throw new BridgeError(400, '请先关闭这个文件标签，再重命名。')
    if (exists(target)) throw new BridgeError(400, '已存在同名文件。')
    const previous = historyFolder(source)
    const next = historyFolder(target)
    await checkHistoryPath(previous)
    if (exists(next)) throw new BridgeError(400, '已存在同名文件的历史版本。')
    await link(source, target)
    let movedHistory = false
    let removedSource = false
    try {
      if (await directory(previous)) { await rename(previous, next); movedHistory = true }
      await unlink(source)
      removedSource = true
      const opened = index.get(source)
      if (opened !== undefined) {
        index.delete(source)
        index.set(target, opened)
        await saveRecent(index)
      }
    } catch (error) {
      if (removedSource) await link(target, source)
      if (movedHistory) await rename(next, previous)
      await unlink(target)
      throw error
    }
    return { file: target }
  })
}

export function deleteBoard(file: string, openFiles: () => Promise<Set<string>>) {
  return withStorageLock(async () => {
    const index = await recentIndex()
    const source = await managedBoard(file, index)
    if ((await openFiles()).has(source)) throw new BridgeError(400, '请先关闭这个画板标签，再移入废纸篓。')
    const trash = join(workspaceState(), 'Trash')
    await mkdir(trash, { recursive: true, mode: 0o700 })
    if (canonicalPath(trash) !== trash) throw new BridgeError(400, '废纸篓目录不能是符号链接。')
    const past = historyFolder(source)
    await checkHistoryPath(past)
    const folder = await mkdtemp(join(trash, 'board-'))
    const target = join(folder, basename(source))
    const targetHistory = historyFolder(target)
    let movedHistory = false
    let movedFile = false
    try {
      if (await directory(past)) {
        await mkdir(dirname(targetHistory), { mode: 0o700 })
        await moveToTrash(past, targetHistory)
        movedHistory = true
      }
      await moveToTrash(source, target)
      movedFile = true
      if (index.delete(source)) await saveRecent(index)
    } catch (error) {
      if (movedFile) await moveToTrash(target, source)
      if (movedHistory) await moveToTrash(targetHistory, past)
      throw error
    }
    return { file: source, trashPath: target }
  })
}

async function moveToTrash(from: string, to: string) {
  try { await rename(from, to) }
  catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error
    if (process.platform === 'win32') throw new Error('无法将画板移入另一驱动器上的 PenX 废纸篓。')
    // mv preserves file and directory metadata when the Trash is on another volume.
    await runFile('/bin/mv', ['-n', from, to], { timeout: 15_000 })
    if (exists(from)) throw new Error('无法移入 PenX 废纸篓。')
  }
}

async function checkHistoryPath(folder: string) {
  if (process.platform === 'win32') {
    if (exists(dirname(folder))) await verifyHistoryDirectory(folder, false)
    if (exists(folder)) await verifyHistoryDirectory(folder, true)
  } else if (canonicalPath(folder) !== folder) {
    throw new BridgeError(400, '版本目录不能是符号链接。')
  }
}

export function folderName(raw: string) {
  const name = raw.trim()
  if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new BridgeError(400, '请输入目录名，不要包含路径。')
  if (process.platform === 'win32' && !windowsAbsolutePath(`C:\\${name}`)) throw new BridgeError(400, '请输入有效的 Windows 目录名。')
  if (Buffer.byteLength(name) > 255) throw new BridgeError(400, '目录名过长。')
  return name
}

export async function existingDirectory(raw: string) {
  const windows = process.platform === 'win32'
  if (!(windows ? windowsAbsolutePath(raw) : isAbsolute(raw)) || raw.split(windows ? /[\\/]/ : '/').includes('..') || raw.includes('\0')) {
    throw new BridgeError(400, '请选择或输入一个已存在文件夹的绝对路径，不要包含 ..。')
  }
  const info = await stat(raw).catch(() => null)
  if (!info?.isDirectory()) throw new BridgeError(400, '找不到这个文件夹，请重新选择。')
  const folder = canonicalPath(raw)
  if (folder.split(windows ? /[\\/]/ : '/').includes('.penx-history')) throw new BridgeError(400, '不能导出到画板的版本历史目录里。')
  return folder
}

const windowsReveal = String.raw`
$arguments = '/select,"' + $env:PENX_NATIVE_PATH + '"'
[void][Diagnostics.Process]::Start([IO.Path]::Combine($env:SystemRoot, 'explorer.exe'), $arguments)
`

async function reveal(target: string, directory: boolean) {
  const present = await stat(target).then(info => info.isDirectory() === directory, () => false)
  if (!present) throw new BridgeError(404, directory ? '这个文件夹已移动或不存在。' : '这份画板已移动或尚未保存。')
  const timeout = 8_000
  try {
    if (process.platform === 'win32') {
      await runWindowsPowerShell(windowsReveal, { timeout, folder: target })
    } else if (process.platform === 'darwin') {
      await runFile('/usr/bin/open', ['-R', target], { timeout })
    } else if (process.platform === 'linux') {
      try {
        await runFile('gdbus', ['call', '--session', '--dest', 'org.freedesktop.FileManager1',
          '--object-path', '/org/freedesktop/FileManager1', '--method', 'org.freedesktop.FileManager1.ShowItems',
          JSON.stringify([pathToFileURL(target).href]), ''], { timeout })
      } catch {
        await runFile('xdg-open', [directory ? target : dirname(target)], { timeout })
      }
    } else throw new Error('当前平台未提供可用的文件管理器。')
  } catch (error) {
    throw new BridgeError(500, (error as { stderr?: string }).stderr?.trim() || '无法在文件管理器中显示。')
  }
}

export function revealFile(file: string) {
  return reveal(file, false)
}

export function revealDirectory(folder: string) {
  return reveal(folder, true)
}

async function pickerFolder(initialFile?: string) {
  if (initialFile) {
    const parent = dirname(penPath(initialFile))
    if (await directory(parent)) return parent
  }
  for (const entry of (await homeDocuments()).recent) {
    const parent = dirname(entry.file)
    if (await directory(parent)) return parent
  }
  return homedir()
}

const windowsPicker = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object Windows.Forms.OpenFileDialog
try {
  $dialog.InitialDirectory = $env:PENX_NATIVE_PATH
  $dialog.Filter = 'PenX (*.pen)|*.pen'
  $dialog.Multiselect = $true
  $dialog.CheckFileExists = $true
  $files = @()
  if ($dialog.ShowDialog() -eq [Windows.Forms.DialogResult]::OK) { $files = @($dialog.FileNames) }
  ConvertTo-Json -Compress -InputObject $files
} finally { $dialog.Dispose() }
`

async function linuxPicker(folder: string, options: { timeout: number; signal: AbortSignal }) {
  const delimiter = `:penx-${randomUUID()}:`
  try {
    const { stdout } = await runFile('zenity', ['--file-selection', '--multiple', `--separator=${delimiter}`,
      '--file-filter=PenX | *.pen *.peN *.pEn *.pEN *.Pen *.PeN *.PEn *.PEN', `--filename=${join(folder, '/')}`], options)
    return stdout.replace(/\n$/, '').split(delimiter)
  } catch (error) {
    const failure = error as { code?: number | string; stderr?: string }
    // Zenity returns status 1 when the user cancels, and -1 on dialog failure.
    if (failure.code === 1 && !failure.stderr?.trim()) return []
    if (failure.code === 'ENOENT') throw new Error('Linux 需要 Zenity 才能使用原生文件选择器。')
    throw new Error(failure.stderr?.trim() || 'Linux 未能打开文件选择器。', { cause: error })
  }
}

export async function selectNativeFiles(root: string, initialFile: string | undefined, signal: AbortSignal) {
  const folder = await pickerFolder(initialFile)
  const options = { timeout: 900_000, signal }
  if (process.platform === 'linux') {
    const files = await linuxPicker(folder, options)
    return files.length ? filesRequested(files) : []
  }
  const { stdout } = await (process.platform === 'win32'
    ? runWindowsPowerShell(windowsPicker, { ...options, folder })
    : runFile('/usr/bin/osascript', ['-l', 'JavaScript', join(root, 'penx_open_dialog.js'), folder], options))
    .catch(error => { throw new Error(error.stderr?.trim() || '系统未能打开文件选择器。', { cause: error }) })
  const files: unknown = JSON.parse(stdout)
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string')) throw new Error('系统文件选择器返回了无法识别的结果。')
  return files.length ? filesRequested(files) : []
}

const windowsFolderPicker = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object Windows.Forms.FolderBrowserDialog
try {
  $dialog.SelectedPath = $env:PENX_NATIVE_PATH
  $dialog.ShowNewFolderButton = $true
  $folders = @()
  if ($dialog.ShowDialog() -eq [Windows.Forms.DialogResult]::OK) { $folders = @($dialog.SelectedPath) }
  ConvertTo-Json -Compress -InputObject $folders
} finally { $dialog.Dispose() }
`

async function directoryFolder(initial?: string) {
  if (initial && isAbsolute(initial) && await directory(initial)) return initial
  return pickerFolder()
}

export async function selectNativeDirectory(root: string, initialDirectory: string | undefined, signal: AbortSignal) {
  const folder = await directoryFolder(initialDirectory)
  const options = { timeout: 900_000, signal }
  if (process.platform === 'linux') {
    try {
      const { stdout } = await runFile('zenity', ['--file-selection', '--directory', `--filename=${join(folder, '/')}`], options)
      const selected = stdout.replace(/\n$/, '')
      return selected ? [selected] : []
    } catch (error) {
      const failure = error as { code?: number | string; stderr?: string }
      if (failure.code === 1 && !failure.stderr?.trim()) return []
      if (failure.code === 'ENOENT') throw new Error('Linux 需要 Zenity 才能使用原生目录选择器。')
      throw new Error(failure.stderr?.trim() || 'Linux 未能打开目录选择器。', { cause: error })
    }
  }
  const { stdout } = await (process.platform === 'win32'
    ? runWindowsPowerShell(windowsFolderPicker, { ...options, folder })
    : runFile('/usr/bin/osascript', ['-l', 'JavaScript', join(root, 'penx_open_dialog.js'), folder, 'directory'], options))
    .catch(error => { throw new Error(error.stderr?.trim() || '系统未能打开目录选择器。', { cause: error }) })
  const folders: unknown = JSON.parse(stdout)
  if (!Array.isArray(folders) || folders.some(item => typeof item !== 'string')) throw new Error('系统目录选择器返回了无法识别的结果。')
  return folders
}

export async function thumbnailPaths(entries: JsonObject[]) {
  const recent = await recentIndex()
  const drafts = draftDirectory()
  return entries.map(entry => {
    const file = penPath(entry.file_path)
    if (dirname(file) !== drafts && !recent.has(file)) throw new BridgeError(400, '这份画板不在 PenX 最近使用或草稿中。')
    return { file, requested: entry.file_path as string, version: entry.version as string }
  })
}

export { unavailable }
