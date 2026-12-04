import { link, lstat, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { RevisionConflict } from '../design-storage'
import { designPath, errorCode, frameMetadata, loadDocument, pythonQuote, readErrorMessage, requireNodePath, type JsonObject } from '../mcp-document'
import { browserHelper, findChrome, pngSize } from './browser'
import { renderHtml, type HtmlOptions } from './html'

export { nativeExport } from './native'
export { cachedThumbnail, cachedThumbnails, previewVersion, stylePreview } from './thumbnail'

interface ScreenshotOptions {
  file: string
  id: string
  out: string
  expectRevision?: string
  noOverwrite?: boolean
}

interface RenderOptions extends HtmlOptions {
  file: string
  out?: string
  htmlOnly?: boolean
  pdf?: boolean
  scale?: number
  width?: number
  height?: number
}

interface CaptureMetadata {
  file: string
  frame: JsonObject
  revision: string
  engine: 'css-preview'
}

function absoluteOutput(file: string): string {
  if (file === '~') return homedir()
  return resolve(file.startsWith('~/') ? join(homedir(), file.slice(2)) : file)
}

function mcpString(args: JsonObject, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value
}

async function prepareFrame(root: string, file: string, frameId: string, expectedRevision?: string) {
  const document = await loadDocument(file).catch(error => { throw new Error(readErrorMessage(error)) })
  if (expectedRevision != null && document.revision !== expectedRevision) throw new RevisionConflict()
  const lineage = requireNodePath(document.data, frameId)
  const node = lineage.at(-1)!
  if (node.type !== 'frame') throw new Error(`${pythonQuote(frameId)} is not a frame`)
  // A page organizes canvas roots. Start with the enclosing drawable node to keep its layout.
  const canvasRoot = lineage.find(ancestor => ancestor.type !== 'page') ?? node
  const html = renderHtml(root, document.data, file, {
    id: String(canvasRoot.id), extraCss: '#stage { margin: 0; overflow: visible; }',
  }).html
  const chrome = await findChrome()
  if (!chrome) throw new Error('frame screenshots need a local Chrome or Chromium installation')
  const metadata: CaptureMetadata = { file, frame: frameMetadata(node), revision: document.revision, engine: 'css-preview' }
  return { html, chrome, metadata }
}

function captureError(error: unknown): Error {
  const context = error instanceof RevisionConflict ? { code: error.code } : {}
  return new Error(JSON.stringify({ ok: false, error: readErrorMessage(error), ...context }))
}

async function capture(root: string, frame: Awaited<ReturnType<typeof prepareFrame>>, id: string) {
  const png = await (await browserHelper(root)).captureFrame(frame.chrome, frame.html, id)
  pngSize(png)
  return png
}

export async function renderFrame(root: string, args: JsonObject): Promise<{ metadata: CaptureMetadata; png: Buffer }> {
  const { file } = await designPath(mcpString(args, 'file_path'))
  const id = mcpString(args, 'frame_id')
  const expected = typeof args.expected_revision === 'string' ? args.expected_revision : undefined
  try {
    const frame = await prepareFrame(root, file, id, expected)
    return { metadata: frame.metadata, png: await capture(root, frame, id) }
  } catch (error) {
    throw captureError(error)
  }
}

async function pngAvailable(output: string): Promise<void> {
  const occupied = await lstat(output).then(() => true, error => {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false
    throw error
  })
  if (occupied) throw new Error(`PNG already exists: ${output}; choose another path`)
}

export async function screenshot(root: string, options: ScreenshotOptions) {
  const file = resolve(options.file)
  const out = absoluteOutput(options.out)
  const frame = await prepareFrame(root, file, options.id, options.expectRevision)
  if (extname(out).toLowerCase() !== '.png') throw new Error('screenshot output must end with .png')
  if (options.noOverwrite) await pngAvailable(out)
  const existing = await stat(out, { bigint: true }).catch(error => {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  if (existing) {
    const source = await stat(file, { bigint: true })
    if (source.ino === existing.ino && source.dev === existing.dev) throw new Error('screenshot output must differ from the design file')
  }
  await mkdir(dirname(out), { recursive: true })
  const workspace = await mkdtemp(join(dirname(out), '.penx-frame-'))
  try {
    const draft = join(workspace, 'preview.png')
    await writeFile(draft, await capture(root, frame, options.id))
    if (options.noOverwrite) {
      await link(draft, out).catch(error => {
        if (errorCode(error) === 'EEXIST') throw new Error(`PNG already exists: ${out}; choose another path`)
        throw error
      })
    } else {
      await rename(draft, out)
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
  const { file: _file, ...metadata } = frame.metadata
  return { ok: true as const, out, frameId: options.id, ...metadata }
}

export async function exportFrame(root: string, args: JsonObject) {
  const output = mcpString(args, 'output_path')
  const out = output.startsWith('~/') ? join(homedir(), output.slice(2)) : output
  if (!isAbsolute(out) || extname(out).toLowerCase() !== '.png') throw new Error('Use an absolute .png output path.')
  const { file } = await designPath(mcpString(args, 'file_path'))
  try {
    const result = await screenshot(root, {
      file, id: mcpString(args, 'frame_id'), out, noOverwrite: true,
      expectRevision: typeof args.expected_revision === 'string' ? args.expected_revision : undefined,
    })
    return { ...result, file }
  } catch (error) {
    throw captureError(error)
  }
}

async function publishFiles(png: Buffer, path: string, pdf?: { data: Buffer; path: string }) {
  await mkdir(dirname(path), { recursive: true })
  const folder = await mkdtemp(join(dirname(path), '.penx-raster-'))
  try {
    const stage = join(folder, 'capture.png')
    await writeFile(stage, png)
    if (pdf) {
      const stagePdf = join(folder, 'capture.pdf')
      await writeFile(stagePdf, pdf.data)
      await rename(stagePdf, pdf.path)
    }
    await rename(stage, path)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

function rgb(background: string): number[] | undefined {
  const hex = background.replace(/^#+/, '').slice(0, 6)
  if (!/^[a-f\d]{6}$/i.test(hex)) return undefined
  return [0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16))
}

export async function render(root: string, options: RenderOptions) {
  const file = resolve(options.file)
  const document = await loadDocument(file)
  const page = renderHtml(root, document.data, file, options)
  const suffix = extname(options.file)
  const stem = suffix ? options.file.slice(0, -suffix.length) : options.file
  const base = options.out || `${stem}${options.id ? '-preview' : ''}`
  const html = `${base}.html`
  await writeFile(html, page.html)
  if (options.htmlOnly) return { ok: true as const, html }
  const chrome = await findChrome()
  if (!chrome) throw new Error('no Chrome/Chromium/Edge found for rasterization')
  const browser = await browserHelper(root)
  const [width, height] = page.size
  const png = base.endsWith('.png') ? base : `${base}.png`
  const scale = options.scale ?? 2
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('render scale must be a positive finite number')
  const capture = await browser.captureRaster(chrome, page.html, {
    width, height, scale, pdf: options.pdf, background: page.autocrop ? rgb(options.bg || '#ffffff') : undefined,
  })
  const pixelSize = pngSize(capture.png)
  if (options.pdf && !capture.pdf?.length) throw new Error('headless pdf export produced no file')
  const pdf = capture.pdf && { data: capture.pdf, path: `${base}.pdf` }
  await publishFiles(capture.png, png, pdf)
  return { ok: true as const, html, png, size: page.size, pixelSize, ...(pdf && { pdf: pdf.path }) }
}
