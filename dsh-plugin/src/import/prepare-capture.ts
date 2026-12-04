import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const scriptName = 'penx-page-capture.js'
const manifest = {
  manifest_version: 3,
  name: 'PenX Current Page Capture',
  version: '1.0.0',
  description: 'Save the current viewport as editable page data when you click the toolbar button.',
  permissions: ['activeTab', 'scripting'],
  action: { default_title: 'Save current page for PenX' },
  background: { service_worker: 'action.js' },
}

// activeTab grants access to the top document on a toolbar click. Keeping both
// calls tied to its documentId prevents a navigation from capturing the next page.
const action = `chrome.action.onClicked.addListener(async (tab) => {
  if (tab.id === undefined) return
  const tabId = tab.id
  try {
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, world: 'ISOLATED', files: ['${scriptName}'],
    })
    const [saved] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [injected.documentId] }, world: 'ISOLATED',
      func: async () => { await globalThis.penxPageCapture.download(); return true },
    })
    if (saved?.result !== true) throw new Error('Capture failed')
    await chrome.action.setBadgeText({ tabId, text: '' })
    await chrome.action.setTitle({ tabId, title: 'Save current page for PenX' })
  } catch {
    await chrome.action.setBadgeText({ tabId, text: '!' }).catch(() => {})
    await chrome.action.setTitle({ tabId, title: 'Capture failed. Open a permitted web page and click again.' }).catch(() => {})
  }
})
`

export async function preparePageCapture(root: string, outputDirectory: string) {
  const [script, devSource] = await Promise.all([
    readFile(join(root, 'pen-import/current-page.js'), 'utf8'),
    readFile(join(root, 'pen-import/dev-source.mjs'), 'utf8'),
  ])
  const extension = new Map([
    ['manifest.json', JSON.stringify(manifest, null, 2) + '\n'], ['action.js', action], [scriptName, script],
  ])
  const output = resolve(outputDirectory)
  const extensionDirectory = join(output, 'chrome-extension')
  const devSourceModule = join(output, 'dev-source.mjs')
  await mkdir(dirname(output), { recursive: true })
  const staging = await mkdtemp(join(dirname(output), '.penx-capture-'))
  try {
    const stagedExtension = join(staging, 'chrome-extension')
    await mkdir(stagedExtension)
    const files = new Map([...extension].map(([name, value]) => [join('chrome-extension', name), value] as const))
    files.set('dev-source.mjs', devSource)
    for (const [name, value] of files) await writeFile(join(staging, name), value, { flag: 'wx', mode: 0o600 })
    try { await rename(staging, output) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      const conflict = new Error('The capture kit needs an empty output directory or a matching existing kit.')
      if (!(await lstat(output)).isDirectory() || !await lstat(extensionDirectory).then(info => info.isDirectory(), () => false)) throw conflict
      const identical = await Promise.all([...files].map(async ([name, value]) => {
        const path = join(output, name)
        return (await lstat(path)).isFile() && await readFile(path, 'utf8') === value
      })).catch(() => [])
      if (identical.length !== files.size || !identical.every(Boolean)) throw conflict
    }
  } finally { await rm(staging, { recursive: true, force: true }) }
  return { ok: true, extensionDirectory, rendererScript: join(extensionDirectory, scriptName), devSourceModule }
}
