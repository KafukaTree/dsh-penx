import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { commitDesign } from '../design-storage'
import { newDocument, newId, collectIds } from '../design/document'
import { inspectDocument } from '../design/validation'
import { errorCode, isObject, isSnapshot, nodePaths, plainTextContent, type JsonObject } from '../mcp-document'
import { renderFrame } from '../render'
import { pngSize } from '../render/browser'
import { childEnvironment, conversionRuntime, convertPayload, importChildLimits, inspectImportBrowser, pageImportRuntime, PageImportError, parseWebpageUrl, runImportChild } from './index'
import { pageIdentity, prepareCapture, readCaptureEnvelope } from './page-capture'
import { convertPortable } from './portable'
import { prepareSvgPaints } from './svg-paints'

interface Options { url?: string; captureFile?: string; capture?: unknown; selection?: unknown; out: string; expectedText?: string; selector?: string; viewport?: string; wait?: number; signal?: AbortSignal }
type Capture = ReturnType<typeof prepareCapture>
type RenderCheck = { engine: 'css-preview'; status: 'passed' | 'failed' | 'unchecked'; width?: number; height?: number }
type GateEvidence = Pick<Capture, 'url' | 'title' | 'headings' | 'password' | 'foregroundText'>
type RegionEvidence = { selector: string; bounds: { x: number; y: number; width: number; height: number }; viewport: { width: number; height: number } }

const selectorErrors = new Map([
  ['invalid', 'Invalid CSS selector. Use a standard CSS selector such as #settings-panel.'],
  ['missing', 'The selector matched no element. Check the final page or increase wait for a delayed render.'],
  ['ambiguous', 'The selector matched more than one element. Specify a unique selector.'],
  ['hidden', 'The selected element is hidden or has no visible bounds. Check the UI state and viewport.'],
  ['covered', 'The selected element is covered. Choose a foreground element or dismiss the overlay.'],
  ['sensitive', 'The selected element is inside a sensitive field. Choose a different region.'],
])

const login = /\bsign[ -]?in\b|\blog[ -]?(?:in|on)\b|\bauthentication (?:required|portal)\b|\bsingle sign.on\b|\bsso\b|登录|登入|登錄|ログイン/iu
const loginAction = /^(?:sign[ -]?in|log[ -]?(?:in|on)|authentication required|登录|登入|登錄|ログイン)(?:$| (?:to|with)\b)/iu
const challenge = /verify (?:that )?you are (?:a )?human|verify you.?re (?:a )?human|checking your browser|security (?:check|verification)|just a moment\b|captcha|access denied|人机验证|安全验证|访问被拒绝|驗證您是否為真人/iu
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()

function editableText(data: JsonObject) {
  const text = []
  for (const lineage of nodePaths(data)) {
    const node = lineage.at(-1)!
    if (node.type !== 'text' || lineage.some(ancestor => ancestor.enabled === false || ancestor.opacity === 0)) continue
    const content = plainTextContent(node.content)
    if (content.trim()) text.push(normalize(content))
  }
  return text
}

export function validatePageSelector(value: unknown): string | undefined {
  if (value === undefined) return
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || value.includes('\0')) {
    throw new Error('selector must contain 1–1024 characters of CSS.')
  }
  return value
}

export function readRegionEvidence(value: unknown, selector: string) {
  if (!isObject(value) || !isObject(value.page)) throw new Error('Missing region evidence.')
  const { url, title, headings, password, foregroundText } = value.page
  const lines = (item: unknown, max: number): item is string[] => Array.isArray(item) && item.length <= max && item.every(line => typeof line === 'string' && line.length <= 256)
  if (typeof title !== 'string' || title.length > 256 || typeof password !== 'boolean' || !lines(headings, 16) || !lines(foregroundText, 26)) {
    throw new Error('Invalid region page evidence.')
  }
  const page: GateEvidence = { url: pageIdentity(url), title, headings, password, foregroundText }
  if (typeof value.error === 'string' && selectorErrors.has(value.error)) return { page, error: selectorErrors.get(value.error)! }
  if (!isObject(value.region) || !isObject(value.region.bounds) || !isObject(value.region.viewport)) throw new Error('Missing region bounds.')
  const { x, y, width, height } = value.region.bounds
  const viewport = value.region.viewport
  const position = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 16384
  if (!position(x) || !position(y) || !position(width) || !position(height) || !width || !height ||
    !position(viewport.width) || !position(viewport.height) || x + width > viewport.width + 0.02 || y + height > viewport.height + 0.02) {
    throw new Error('Invalid region bounds.')
  }
  const region: RegionEvidence = { selector, bounds: { x, y, width, height }, viewport: { width: viewport.width, height: viewport.height } }
  return { page, region }
}

export function gateReason(capture: GateEvidence, expected?: string, editable: string[] = []) {
  const location = new URL(capture.url)
  const headings = [capture.title, ...capture.headings].join(' · ')
  const pageText = capture.foregroundText?.filter((line): line is string => line !== null).map(normalize) ?? editable
  const shortPage = pageText.length <= 25 ? pageText.join(' ').slice(0, 2048) : ''
  const gatePath = /(?:^|\/)(?:challenge|captcha|cdn-cgi\/challenge-platform)(?:\/|$)/iu.test(location.pathname)
  if (gatePath || challenge.test(headings) || challenge.test(shortPage)) return 'The page is an access challenge or denial.'
  const loginPath = /(?:^|[./_-])(?:login|logon|sign[-_]?in|sso|oauth2?|authorize|auth)(?:[./_-]|$)/iu.test(location.hostname + location.pathname)
  const loginPrompt = /(?:sign in|log in) (?:to continue|to your account)|请(?:先)?登录|請(?:先)?登入/iu.test(shortPage)
  const signInHeading = [capture.title, ...capture.headings].some(line => loginAction.test(normalize(line)))
  const signInAction = pageText.some(line => loginAction.test(line))
  const loginEndpoint = /(?:^|\/)(?:login|logon|sign[-_]?in)\/?$/iu.test(location.pathname)
  const credentialForm = capture.password && (loginEndpoint || signInHeading || signInAction || pageText.some(text => /^(?:email address|email|username|用户名|电子邮箱)$/iu.test(text)))
  const corroboratedLogin = loginPath && (signInAction || signInHeading) || signInHeading && signInAction
  if ((loginPrompt || credentialForm || corroboratedLogin) && !(expected && login.test(expected))) {
    return 'The captured page appears to be a login screen. A login-screen import requires matching expected login text.'
  }
}

function relinkAssets(value: unknown, names: Set<string>, folder: string, used: Set<string>) {
  if (Array.isArray(value)) { for (const child of value) relinkAssets(child, names, folder, used); return }
  if (!isObject(value)) return
  if (Object.hasOwn(value, 'url')) {
    const name = typeof value.url === 'string' && value.url.replace(/^\.\//u, '')
    if (!name || !names.has(name)) throw new Error('The converter returned an unresolved resource path.')
    value.url = `${folder}/${name}`
    used.add(name)
  }
  for (const child of Object.values(value)) relinkAssets(child, names, folder, used)
}

// The converter may flatten a page with a single text or image into one drawable. Give it a selectable page frame.
function pageRoot(data: JsonObject, capture: Capture, id: string, viewportOnly: boolean) {
  if (!Array.isArray(data.children) || data.children.length !== 1 || !isObject(data.children[0]) || data.children[0].id !== id) {
    throw new Error('The converter did not return one page root.')
  }
  const viewport = capture.payload.snapshot.viewport as JsonObject
  if (data.children[0].type === 'frame') {
    if (viewportOnly) Object.assign(data.children[0], { width: viewport.w, height: viewport.h, clip: true })
    return id
  }
  const rootId = newId(collectIds(data))
  data.children = [{ id: rootId, type: 'frame', layout: 'none', clip: true, name: capture.title || new URL(capture.url).hostname,
    width: viewport.w, height: viewportOnly ? viewport.h : capture.payload.snapshot.documentHeight ?? viewport.h, children: data.children }]
  return rootId
}

export async function importPageState(root: string, options: Options) {
  const { signal } = options
  signal?.throwIfAborted()
  if ([options.url, options.captureFile, options.capture].filter(value => value !== undefined).length !== 1) throw new Error('Provide exactly one URL, capture file, or capture envelope.')
  if (typeof options.out !== 'string' || !options.out || extname(options.out).toLowerCase() !== '.pen') throw new Error('Provide a new .pen output path.')
  const page = options.url === undefined ? undefined : parseWebpageUrl(options.url)
  if (options.url !== undefined && (!page || options.url.length > 8192)) throw new Error('Provide a credential-free HTTP(S) URL.')
  const selector = validatePageSelector(options.selector)
  const rendererSelection = options.selection !== undefined && options.capture !== undefined && selector
  if (selector && !page && !rendererSelection) throw new Error('selector requires a live URL or renderer capture.')
  if (options.captureFile !== undefined && (typeof options.captureFile !== 'string' || !options.captureFile.trim())) throw new Error('Provide a local page capture file.')
  const expected = options.expectedText === undefined ? undefined : typeof options.expectedText === 'string' && normalize(options.expectedText)
  if (options.expectedText !== undefined && (!expected || options.expectedText.length > 256)) throw new Error('expectedText must contain 1–256 characters.')
  const viewport = options.viewport ?? '1440x900', wait = options.wait ?? 800
  if (!/^[1-9]\d{0,4}x[1-9]\d{0,4}$/u.test(viewport) || viewport.split('x').some(size => Number(size) > 8192)) throw new Error('Viewport must be WIDTHxHEIGHT, up to 8192 per dimension.')
  if (!Number.isSafeInteger(wait) || wait < 0 || wait > 30_000) throw new Error('wait must be 0–30000 milliseconds.')
  const requested = resolve(options.out)
  await mkdir(dirname(requested), { recursive: true })
  const out = join(await realpath(dirname(requested)), basename(requested))
  if (isSnapshot(out)) throw new Error('History snapshots are read-only.')
  if (await lstat(out).then(() => true, error => { if (errorCode(error) !== 'ENOENT') throw error; return false })) throw new Error('Output already exists. Choose a new .pen path.')

  const source = page ? 'anonymous_url' as const : 'capture_file' as const
  const verification = { converter: null as 'portable-dom' | 'pencil' | null, expectedTextMatched: null as boolean | null, editableTextMatched: null as boolean | null,
    captureScope: null as 'viewport' | 'full_page' | 'region' | null, region: undefined as RegionEvidence | undefined,
    editableTextNodes: 0, nodes: 0, assetsChecked: 0, assetsDecoded: 0 as number | null, svgVectorized: 0, svgRasterPreviews: 0,
    converterWarnings: 0, lintWarnings: 0, render: { engine: 'css-preview', status: 'unchecked' } as RenderCheck }
  const metadata = { url: page ? pageIdentity(page.href) : null as string | null, title: null as string | null }
  const warnings = new Set<string>()
  const blocked = (reason: string) => ({ ok: false as const, status: 'blocked' as const, source, ...metadata, warnings: [...warnings], reason, verification })
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'penx-page-state-'))
  try {
    const runtime = page || options.capture !== undefined ? undefined : await conversionRuntime(root)
    let input = options.captureFile
    let selection = options.selection
    if (page) {
      const setup = await pageImportRuntime(root)
      if ('message' in setup) return blocked(setup.message)
      const { capture: captureScript, chrome } = setup.runtime
      const urlFile = join(scratch, 'url')
      input = join(scratch, 'capture.json')
      await writeFile(urlFile, page.href, { flag: 'wx', mode: 0o600 })
      try {
        await runImportChild(['--max-old-space-size=512', captureScript, `--url-file=${urlFile}`, input, viewport, String(wait), '--page-state-portable', ...(selector ? [selector] : [])], {
          ...importChildLimits, signal, cwd: scratch, env: { ...childEnvironment(scratch), PENX_IMPORT_CHROME: chrome },
        })
      } catch (error) {
        signal?.throwIfAborted()
        const http = /^capture-http-status ([45]\d\d)$/mu.exec(String((error as { stderr?: string }).stderr))
        return blocked(http ? `Anonymous navigation returned HTTP ${http[1]}.` : new PageImportError('capture').message)
      }
    }
    let envelope = options.capture !== undefined ? options.capture : await readCaptureEnvelope(resolve(input!))
    if (selector) {
      if (page) {
        selection = envelope
        envelope = isObject(selection) ? selection.envelope : undefined
      }
      const evidence = readRegionEvidence(selection, selector)
      metadata.url = evidence.page.url
      metadata.title = evidence.page.title
      verification.region = evidence.region
      if (evidence.region) verification.captureScope = 'region'
      const reason = gateReason(evidence.page, expected || undefined) ?? evidence.error
      if (reason) return blocked(reason)
    }
    let capture = prepareCapture(envelope, !runtime)
    const viewportOnly = capture.viewportCapture
    if (verification.region) {
      const { w, h } = capture.payload.snapshot.viewport as JsonObject
      if (!viewportOnly || capture.url !== metadata.url || w !== verification.region.bounds.width || h !== verification.region.bounds.height) {
        return blocked('The captured layers do not match the selected region. Retry after the page settles.')
      }
    }
    verification.captureScope = verification.region ? 'region' : viewportOnly ? 'viewport' : 'full_page'
    metadata.url = capture.url
    metadata.title = capture.title
    for (const warning of capture.warnings) warnings.add(warning)
    const earlyGate = gateReason(capture, expected || undefined)
    if (earlyGate) return blocked(earlyGate)

    const converted = join(scratch, 'conversion'), previews = join(scratch, 'previews')
    await Promise.all([mkdir(converted), mkdir(previews)])
    const staged = join(converted, 'source.pen'), payload = join(scratch, 'payload.json')
    await Promise.all([writeFile(staged, JSON.stringify(newDocument()), { mode: 0o600 }), writeFile(payload, JSON.stringify(capture.payload), { mode: 0o600 })])
    let pencil
    if (runtime && !capture.portableCapture) {
      try {
        pencil = await convertPayload(runtime, payload, staged, previews, {
          env: childEnvironment(scratch), signal, flags: ['--permission', '--allow-addons', '--max-old-space-size=768',
            `--allow-fs-read=${scratch}`, `--allow-fs-read=${await realpath(runtime.engine)}`, `--allow-fs-read=${await realpath(runtime.appFolderPath)}`,
            `--allow-fs-write=${converted}`, `--allow-fs-write=${previews}`],
        })
      } catch (error) {
        signal?.throwIfAborted()
        if (!(error instanceof PageImportError)) throw error
        warnings.add('The local Pencil converter failed. The portable converter was used.')
        await rm(converted, { recursive: true, force: true })
        await mkdir(converted)
        capture = prepareCapture(envelope, true)
        for (const warning of capture.warnings) warnings.add(warning)
        await writeFile(payload, JSON.stringify(capture.payload), { mode: 0o600 })
      }
    }
    verification.converter = pencil ? 'pencil' : 'portable-dom'
    let data: JsonObject, rootId: string
    let vectorized = new Set<string>()
    if (pencil) {
      verification.converterWarnings = pencil.warnings
      if (pencil.warnings) warnings.add(`Pencil reported ${pencil.warnings} conversion warning(s).`)
      data = pencil.data
      rootId = pageRoot(data, capture, pencil.rootId, viewportOnly)
    } else {
      const portable = convertPortable(capture)
      data = portable.data
      rootId = portable.rootId
      vectorized = portable.vectorizedAssets
      verification.svgVectorized = vectorized.size
      verification.converterWarnings = portable.warnings.length
      for (const warning of portable.warnings) warnings.add(warning)
      for (const [name, bytes] of portable.assets) await writeFile(join(converted, name), bytes, { flag: 'wx', mode: 0o600 })
    }
    const editable = editableText(data)
    verification.editableTextNodes = editable.length
    const gate = gateReason(capture, expected || undefined, editable)
    if (gate) return blocked(gate)
    if (expected) {
      verification.editableTextMatched = editable.join(' ').includes(expected)
      if (!verification.editableTextMatched) {
        verification.expectedTextMatched = false
        return blocked('The expected text was absent from the editable text layers.')
      }
      if (capture.foregroundText) {
        // A covered run breaks adjacency even when its neighbours are both visible.
        const foreground = capture.foregroundText.map(line => line === null ? '\u0000' : normalize(line)).join(' ')
        verification.expectedTextMatched = foreground.includes(expected)
        if (!verification.expectedTextMatched) return blocked('The expected text could not be confirmed in the source foreground.')
      } else warnings.add('The source has no foreground hit-test evidence. Expected text matched only the converted editable layers.')
    }
    const lint = inspectDocument(data)
    verification.nodes = lint.count
    verification.lintWarnings = lint.warnings.length
    if (lint.errors.length) return blocked(`The converted document has ${lint.errors.length} structural error(s).`)
    if (lint.warnings.length) warnings.add(`Layout inspection reported ${lint.warnings.length} warning(s).`)
    if (lint.count < 2) warnings.add('The page produced a single layer.')

    const assetName = `penx-assets-${randomUUID()}`, folder = join(scratch, assetName)
    const expectedAssets = new Map([...capture.payload.images, ...capture.payload.fonts].map(asset => [basename(new URL(asset.url).pathname), asset]))
    const names = new Set<string>()
    const svgImages = new Map<string, Buffer>()
    await mkdir(folder, { mode: 0o700 })
    for (const entry of await readdir(converted, { withFileTypes: true })) {
      if (entry.name === basename(staged)) continue
      const asset = expectedAssets.get(entry.name)
      if (!entry.isFile() || !asset) return blocked('The converter emitted an unexpected resource.')
      const path = join(converted, entry.name)
      if ((await lstat(path)).size !== Buffer.byteLength(asset.base64, 'base64')) return blocked('The converted resource size failed verification.')
      const raw = await readFile(path)
      if (raw.toString('base64') !== asset.base64) return blocked('The converted resource bytes failed verification.')
      names.add(entry.name)
      if (asset.contentType === 'image/svg+xml') svgImages.set(entry.name, raw)
      await writeFile(join(folder, entry.name), raw, { flag: 'wx', mode: 0o600 })
    }
    verification.assetsChecked = names.size
    if ([...expectedAssets.keys()].some(name => !names.has(name) && !vectorized.has(name))) warnings.add('Some captured assets were not emitted by the converter.')
    const { previews: svgPreviews, originals, unavailable } = await prepareSvgPaints(data, svgImages, signal)
    for (const [name, png] of svgPreviews) {
      await writeFile(join(folder, name), png, { flag: 'wx', mode: 0o600 })
      names.add(name)
    }
    verification.svgRasterPreviews = svgPreviews.size
    if (unavailable) warnings.add(`${unavailable} SVG image asset(s) could not be prepared for the native editor.`)
    const used = new Set(originals)
    relinkAssets(data, names, assetName, used)
    if (used.size < names.size) warnings.add('Some converted assets have no editable-layer reference.')
    if (capture.payload.fonts.length) warnings.add('The CSS preview uses system font fallback for imported font faces.')
    if (expectedAssets.size) {
      const browser = await inspectImportBrowser()
      verification.assetsDecoded = null
      if (browser.status === 'found') {
        try {
          const result = await runImportChild([join(resolve(root), 'pen-import/capture.mjs'), '--verify-assets', payload], {
            ...importChildLimits, timeout: 60_000, signal, cwd: scratch, env: { ...childEnvironment(scratch), PENX_IMPORT_CHROME: browser.executable },
          })
          const count = /^decoded-assets (\d+)$/mu.exec(result.stdout)
          if (count) verification.assetsDecoded = Number(count[1])
        } catch { signal?.throwIfAborted() }
      }
      if (verification.assetsDecoded !== expectedAssets.size) warnings.add('Some captured assets could not be decoded by the offline browser.')
    }
    const renderInput = join(scratch, 'preview.pen')
    await writeFile(renderInput, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    try {
      const { png } = await renderFrame(root, { file_path: renderInput, frame_id: rootId })
      const [width, height] = pngSize(png)
      verification.render = { engine: 'css-preview', status: 'passed', width, height }
      const capturedSize = capture.payload.snapshot.viewport as JsonObject
      if (viewportOnly && (width !== Math.ceil(Number(capturedSize.w)) || height !== Math.ceil(Number(capturedSize.h)))) {
        verification.render.status = 'failed'
        warnings.add('The preview dimensions differ from the captured viewport.')
      }
    } catch {
      verification.render.status = 'failed'
      warnings.add('The offline frame preview failed to render. Visual verification is incomplete.')
    }

    const assets = names.size ? join(dirname(out), assetName) : null
    let owned = false, published = false
    try {
      signal?.throwIfAborted()
      if (assets) {
        await mkdir(assets, { mode: 0o700 })
        owned = true
        for (const name of names) await copyFile(join(folder, name), join(assets, name), constants.COPYFILE_EXCL)
      }
      signal?.throwIfAborted()
      const { revision } = await commitDesign(out, data, { createOnly: true })
      published = true
      const status = !expected ? 'needs_confirmation' as const : warnings.size ? 'partial' as const : 'verified' as const
      return { ok: true as const, status, source, url: capture.url, title: capture.title, out, rootId, revision, assetDirectory: assets, warnings: [...warnings], verification }
    } finally {
      if (owned && !published) await rm(assets!, { recursive: true, force: true })
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof PageImportError) return blocked('Pencil could not convert the captured page.')
    throw error
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
