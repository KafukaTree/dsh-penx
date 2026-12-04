import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, realpath, rename, unlink, utimes } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import {
  errorCode, historyFolder, isSnapshot, openSavedFile, parseDocument, parseExactDocument, requireUniqueKeys, revisionOf,
  verifyHistoryDirectory,
  type JsonObject, type SavedDocument,
} from './mcp-document'
import { runWindowsPowerShell } from './windows'

export interface DesignRecord extends SavedDocument {
  raw: Buffer
  modifiedNs: bigint
  mode: number
}

export class RevisionConflict extends Error {
  readonly code = 'revision_conflict'

  constructor() {
    super('file changed since it was inspected; run penx info and re-read the target nodes')
  }
}

export async function readDesign(file: string): Promise<DesignRecord> {
  const source = await openSavedFile(file, true)
  try {
    const raw = await source.readFile()
    const info = await source.stat({ bigint: true })
    return { ...parseDocument(raw), raw, modifiedNs: info.mtimeNs, mode: Number(info.mode & 0o777n) }
  } finally {
    await source.close()
  }
}

const initializeWindowsLock = String.raw`
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$trusted = @($user.Value, $system.Value, $admins.Value)
$trustedAncestors = $trusted + @('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') # TrustedInstaller
$local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if (-not $local -or $local -notmatch '^[A-Za-z]:\\') { throw 'Local AppData must be on a local Windows drive.' }
for ($ancestor = Get-Item -LiteralPath $local -Force; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
  # DirectoryInfo.Parent has filesystem attributes but no provider-added PSIsContainer property.
  if (-not ($ancestor.Attributes -band [IO.FileAttributes]::Directory) -or ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Local AppData must not traverse Windows reparse points.'
  }
  $parentAcl = Get-Acl -LiteralPath $ancestor.FullName
  if ($trustedAncestors -notcontains $parentAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value) {
    throw 'Unexpected owner on the Local AppData path.'
  }
  foreach ($rule in $parentAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $trustedAncestors -notcontains $rule.IdentityReference.Value -and
        -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        ($rule.FileSystemRights -band ([Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'))) {
      throw 'Another account can replace part of the Local AppData path.'
    }
  }
}
$lock = Join-Path $local 'PenX.StorageLock'
$security = New-Object Security.AccessControl.DirectorySecurity
$security.SetOwner($user)
$security.SetAccessRuleProtection($true, $false)
foreach ($sid in @($user, $system, $admins)) {
  $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $security.AddAccessRule($rule)
}
[void][IO.Directory]::CreateDirectory($lock, $security)
$item = Get-Item -LiteralPath $lock -Force
if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid PenX lock directory.' }
$acl = Get-Acl -LiteralPath $lock
if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value) {
  throw 'The PenX lock directory must be private to this Windows user.'
}
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { throw 'Unexpected PenX lock access.' }
}
foreach ($entry in Get-ChildItem -LiteralPath $lock -Force) {
  if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid PenX lock data.' }
  $acl = Get-Acl -LiteralPath $entry.FullName
  if ($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw 'Unexpected PenX lock data owner.' }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { throw 'Unexpected PenX lock data access.' }
  }
}
ConvertTo-Json -Compress -InputObject $lock
`

let windowsLockDirectory: Promise<string> | undefined

async function openWindowsLockDirectory() {
  try {
    const { stdout } = await runWindowsPowerShell(initializeWindowsLock, { timeout: 15_000 })
    const folder: unknown = JSON.parse(stdout)
    if (typeof folder !== 'string' || !win32.isAbsolute(folder)) throw new Error('Invalid Windows lock path.')
    return await realpath(folder)
  } catch (cause) {
    throw new Error('PenX could not verify a private Windows lock directory under Local AppData.', { cause })
  }
}

async function lockDirectory() {
  if (process.platform === 'win32') {
    windowsLockDirectory ??= openWindowsLockDirectory().catch(error => { windowsLockDirectory = undefined; throw error })
    const folder = await windowsLockDirectory
    if (!(await lstat(folder)).isDirectory() || (await realpath(folder)).toLowerCase() !== folder.toLowerCase()) {
      throw new Error('The PenX lock directory must not be a Windows junction or symlink.')
    }
    return folder
  }
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('PenX storage requires a POSIX user ID.')
  const folder = `/tmp/penx-storage-${uid}`
  await mkdir(folder, { mode: 0o700, recursive: true })
  const info = await lstat(folder)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error('PenX storage lock directory must be private to the current user.')
  }
  return folder
}

// SQLite releases the operating system lock when a DSH, MCP, or CLI process dies.
export async function withStorageLock<T>(action: () => Promise<T>): Promise<T> {
  const file = join(await lockDirectory(), 'write-lock.sqlite')
  if (process.platform === 'win32') {
    for (const suffix of ['', '-journal', '-shm', '-wal']) {
      const info = await lstat(file + suffix).catch(error => { if (errorCode(error) !== 'ENOENT') throw error })
      if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Invalid Windows PenX lock file.')
    }
  }
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(file)
  const deadline = performance.now() + 10_000
  try {
    for (;;) {
      try {
        database.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5 || performance.now() >= deadline) throw error
        await setTimeout(20)
      }
    }
    return await action()
  } finally {
    database.close()
  }
}

async function stageBytes(destination: string, raw: Buffer, mode: number, publish: (stage: string) => Promise<void>) {
  const stage = join(dirname(destination), `.penx-${randomUUID()}.tmp`)
  const output = await open(stage, 'wx', 0o600)
  try {
    try {
      await output.writeFile(raw)
      // Windows chmod toggles the read-only attribute shared by hard links.
      if (process.platform !== 'win32') await output.chmod(mode)
      await output.sync()
    } finally {
      await output.close()
    }
    await publish(stage)
  } finally {
    await unlink(stage).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error
    })
  }
}

async function safeHistoryFolder(file: string): Promise<string> {
  const folder = historyFolder(file)
  await verifyHistoryDirectory(folder, true)
  return folder
}

export async function recordSnapshot(file: string, raw: Buffer, modifiedNs: bigint): Promise<string> {
  const snapshot = join(await safeHistoryFolder(file), revisionOf(raw) + '.pen')
  await stageBytes(snapshot, raw, 0o400, async stage => {
    const seconds = Number(modifiedNs) / 1e9
    await utimes(stage, seconds, seconds)
    await link(stage, snapshot).catch(async error => {
      if (errorCode(error) !== 'EEXIST') throw error
      if (process.platform === 'win32' && (await readDesign(snapshot)).revision !== revisionOf(raw)) {
        throw new Error('The existing PenX history snapshot does not match its revision.')
      }
    })
  })
  return snapshot
}

export async function trackHistory(file: string): Promise<void> {
  const folder = historyFolder(file)
  await mkdir(dirname(folder), { mode: 0o700, recursive: true })
  await verifyHistoryDirectory(folder, false)
  await mkdir(folder, { mode: 0o700, recursive: true })
  await safeHistoryFolder(file)
}

interface CommitOptions {
  expectedRevision?: string
  createOnly?: boolean
  trackHistory?: boolean
  indent?: number
  preservesExactNumbers?: boolean
}

export async function commitDesign(file: string, data: JsonObject, options: CommitOptions = {}) {
  if (isSnapshot(file)) throw new Error('History snapshots are read-only. Save an editable copy to a new path.')
  const { expectedRevision, createOnly = false, indent } = options
  if (!createOnly && expectedRevision === undefined) throw new Error('Pass the inspected revision before replacing a .pen file.')
  return withStorageLock(async () => {
    const current = createOnly ? null : await readDesign(file).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error
      return null
    })
    if (!createOnly && current?.revision !== expectedRevision) throw new RevisionConflict()
    const next = { ...data }
    if (current) {
      if (!Object.hasOwn(next, 'fileToken') && typeof current.data.fileToken === 'string') next.fileToken = current.data.fileToken
      const previous = parseExactDocument(current.raw)
      requireUniqueKeys(previous)
      if (previous.hasPreciseNumbers && !options.preservesExactNumbers) {
        throw new Error('This board contains numbers that require exact JSON precision. Use apply_batch to edit it.')
      }
      if (isDeepStrictEqual(previous.data, next)) {
        if (options.trackHistory) await trackHistory(file)
        return { revision: current.revision, baseRevision: current.revision }
      }
    }
    if (!Object.hasOwn(next, 'version')) next.version = '2.25'
    if (!Object.hasOwn(next, 'fileToken')) next.fileToken = randomUUID()
    const raw = Buffer.from(JSON.stringify(next, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite numbers cannot be saved in a .pen document.')
      return value
    }, indent))
    const revision = revisionOf(raw)
    if (options.trackHistory) await trackHistory(file)
    if (current?.revision === revision) return { revision, baseRevision: revision }
    await stageBytes(file, raw, current?.mode ?? 0o600, async stage => {
      if (createOnly) {
        await link(stage, file).catch(error => {
          if (errorCode(error) !== 'EEXIST') throw error
          throw new Error(`design already exists: ${file}; use penx info to inspect it`)
        })
      } else {
        if (!current) throw new RevisionConflict()
        const historyExists = await lstat(historyFolder(file)).then(info => {
          if (process.platform === 'win32' && !info.isDirectory()) {
            throw new Error('The PenX history directory must be local to this board.')
          }
          return info.isDirectory()
        }, error => {
          if (errorCode(error) !== 'ENOENT') throw error
          return false
        })
        if (historyExists) await recordSnapshot(file, current.raw, current.modifiedNs)
        const latest = await readDesign(file).catch(() => null)
        if (latest?.revision !== current.revision) throw new RevisionConflict()
        await rename(stage, file)
      }
    })
    return { revision, baseRevision: current?.revision ?? null }
  })
}
