import { link, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join } from 'node:path'
import type { CDPSession, Page } from 'playwright-core'
import { RevisionConflict, withStorageLock } from '../design-storage'
import { designPath, errorCode, loadReferenceDocument, nodePaths, openSavedFile, readErrorMessage, revisionOf, revisionPattern, type JsonObject } from '../mcp-document'
import { assetUrl } from './assets'
import { browserHelper, findChrome, pngSize } from './browser'
import { renderHtml } from './html'
import { ObservedResources } from './thumbnail-dependencies'

const TILE = { width: 512, height: 360 }
const NODE_LIMIT = 6000
const MISSING_IMAGE = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="48" viewBox="0 0 80 48"><rect width="80" height="48" fill="#fff5db"/><path d="m0 0 80 48m0-48L0 48" stroke="#c88f32"/></svg>').toString('base64')
const MISSING_IMAGE_MARKER = `${MISSING_IMAGE}#penx-unavailable-image-`
const REVIEW_CSS = `html, body { overflow: hidden; }
  #stage { margin: 0; overflow: visible; transform-origin: 0 0; }
  [data-review-ancestor] > :not([data-review-ancestor]):not([data-review-target]) { visibility: hidden !important; }`

type Size = [number, number]
type Box = { x: number; y: number; width: number; height: number }
type Frame = { id: string; name: string; inspect: string[] }
type Group = { rootId: string; variants: Map<string, string>; frames: Frame[] }
type Issue = { kind: string; nodeId: string; parentId?: string; ref?: string; message?: string; overflowPx?: Record<string, number>; clipped?: boolean }
interface Measurement {
  id: string
  status: 'measured' | 'not_rendered'
  type?: string
  bounds?: Box
  color?: string
  backgroundColor?: string
  backgroundImage?: string
  opacity?: string
  borderRadius?: string
  boxShadow?: string
  font?: { family: string; size: string; weight: string; style: string; lineHeight: string; letterSpacing: string
    renderedFonts?: { family: string; postScriptName: string }[] }
}
interface Report {
  id: string
  name: string
  status: 'rendered' | 'unavailable'
  size: Size | null
  nodesChecked: number
  nodesOmitted: number
  issueCount: number
  issues: Issue[]
  measurements?: Measurement[]
}
type Tile = { report: Report; image?: string }

function idList(value: unknown, label: string, limit: number): string[] {
  if (!Array.isArray(value) || !value.length || value.length > limit
    || !value.every(id => typeof id === 'string' && id.length) || new Set(value).size !== value.length) {
    throw new Error(`${label} must contain 1–${limit} distinct, non-empty node IDs.`)
  }
  return value
}

function groupFrames(data: JsonObject, frameIds: string[], inspectIds: string[]): Group[] {
  const inspectRoots = new Map<string, string>()
  for (const id of inspectIds) {
    const parts = id.split('/')
    if (!parts.every(Boolean)) throw new Error(`Invalid instance node path: ${id}`)
    inspectRoots.set(id, parts[0]!)
  }
  const wanted = new Set([...frameIds, ...inspectRoots.values()])
  const paths = new Map<string, JsonObject[]>()
  const ids = new Set<string>()
  const duplicate = new Set<string>()
  for (const path of nodePaths(data)) {
    const id = path.at(-1)!.id
    if (typeof id !== 'string') continue
    if (ids.has(id)) duplicate.add(id)
    ids.add(id)
    if (wanted.has(id)) paths.set(id, path)
  }
  for (const id of wanted) {
    if (!paths.has(id)) throw new Error(`Node ID not found: ${id}`)
    if (duplicate.has(id)) throw new Error(`Ambiguous node ID: ${id}`)
  }
  const frames = new Map<string, Frame>()
  const groups = new Map<string, Group>()
  for (const id of frameIds) {
    const path = paths.get(id)!
    const node = path.at(-1)!
    if (node.type !== 'frame') throw new Error(`${id} is not a frame.`)
    const rootId = path.find(ancestor => ancestor.type !== 'page')!.id
    if (typeof rootId !== 'string' || !rootId || duplicate.has(rootId)) throw new Error(`Frame ${id} has no unique enclosing canvas root.`)
    const variants = new Map<string, string>()
    for (const [index, ancestor] of path.entries()) {
      const branch = path[index + 1]?.id
      if (ancestor.type === 'variants' && typeof ancestor.id === 'string' && typeof branch === 'string') variants.set(ancestor.id, branch)
    }
    const key = JSON.stringify([rootId, [...variants]])
    const group = groups.get(key) ?? { rootId, variants, frames: [] }
    const frame: Frame = { id, name: typeof node.name === 'string' ? node.name : '', inspect: [] }
    frames.set(id, frame)
    group.frames.push(frame)
    groups.set(key, group)
  }
  for (const [id, root] of inspectRoots) {
    const path = paths.get(root)!
    if (id !== root && path.at(-1)!.type !== 'ref') throw new Error(`Inspection path ${id} must begin with a saved instance ID.`)
    const owner = [...path].reverse().find(node => typeof node.id === 'string' && frames.has(node.id))
    if (!owner) throw new Error(`Inspection node ${id} is outside the requested frames.`)
    frames.get(String(owner.id))!.inspect.push(id)
  }
  return [...groups.values()]
}

// Executed in Chromium. Keep layout at its saved enclosing root until measurements are complete.
function inspectFrame({ id, inspect, tile, issueLimit, nodeLimit, imageErrors, imageMarker }: {
  id: string; inspect: string[]; tile: typeof TILE; issueLimit: number; nodeLimit: number; imageErrors: string[]; imageMarker: string
}): { unavailable: string } | { size: Size; capture: Size; nodesChecked: number; nodesOmitted: number; issues: Issue[]; issueCount: number; measurements: Measurement[] } {
  const stage = document.getElementById('stage')!
  stage.style.transform = ''
  for (const previous of stage.querySelectorAll('[data-review-ancestor],[data-review-target],[data-review-font]')) {
    previous.removeAttribute('data-review-ancestor')
    previous.removeAttribute('data-review-target')
    previous.removeAttribute('data-review-font')
  }
  const selector = (id: string) => `[data-pen-node-id="${CSS.escape(id)}"]`
  const matches = stage.querySelectorAll<HTMLElement>(selector(id))
  if (matches.length !== 1) return { unavailable: matches.length ? 'Frame resolved to multiple elements.' : 'Frame is hidden or absent from this preview.' }
  const frame = matches[0]!
  const boxes = new Map<Element, DOMRect>()
  const boxOf = (element: Element) => {
    const box = boxes.get(element) ?? element.getBoundingClientRect()
    boxes.set(element, box)
    return box
  }
  const box = boxOf(frame)
  if (box.width <= 0 || box.height <= 0) return { unavailable: 'Frame has no visible area.' }
  const round = (value: number) => Math.round(value * 100) / 100
  const overhang = (inner: DOMRect, outer: DOMRect) => Object.fromEntries(Object.entries({
    left: outer.left - inner.left, right: inner.right - outer.right, top: outer.top - inner.top, bottom: inner.bottom - outer.bottom,
  }).filter(([, distance]) => distance > 1).map(([side, distance]) => [side, round(distance)]))
  const descendants = frame.querySelectorAll<HTMLElement>('[data-pen-node-id]')
  const nodesChecked = Math.min(1 + descendants.length, nodeLimit)
  // Keep reference and text failures visible even when decorative layers overhang first.
  const references: Issue[] = [], text: Issue[] = [], layout: Issue[] = []
  let issueCount = 0
  function add(bucket: Issue[], issue: Issue) {
    issueCount++
    if (bucket.length < issueLimit) bucket.push(issue)
  }
  for (let index = 0; index < nodesChecked; index++) {
    const el = index ? descendants[index - 1]! : frame
    const nodeId = el.dataset.penNodeId || id
    const type = el.dataset.penType
    if (el.dataset.penRefIssue) {
      add(references, { kind: el.dataset.penRefIssue === 'cycle' ? 'reference_cycle' : 'missing_reference', nodeId, ref: el.dataset.penRef })
    }
    if (imageErrors.length && el.style.backgroundImage.includes(imageMarker)) {
      for (const marker of el.style.backgroundImage.matchAll(/#penx-unavailable-image-(\d+)/g)) {
        const message = imageErrors[Number(marker[1])]
        if (message) add(references, { kind: 'unavailable_image', nodeId, message })
      }
    }
    const bounds = boxOf(el)
    if (type === 'group') continue
    if ((!bounds.width || !bounds.height) && (type === 'frame' || type === 'text') && (el.childElementCount || el.textContent)) {
      add(layout, { kind: 'no_visible_area', nodeId, message: 'This rendered node has content and a zero-sized box.' })
    }
    if (type === 'text' && el.textContent && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 || el.style.height)) {
      const range = document.createRange()
      range.selectNodeContents(el)
      const overflowPx = overhang(range.getBoundingClientRect(), bounds)
      if (Object.keys(overflowPx).length) add(text, { kind: 'text_overflow', nodeId, overflowPx })
    }
    const parent = el.parentElement?.closest<HTMLElement>('[data-pen-type="frame"]')
    if (!parent) continue
    const overflowPx = overhang(bounds, boxOf(parent))
    if (Object.keys(overflowPx).length) add(layout, {
      kind: 'layout_overflow', nodeId, parentId: parent.dataset.penNodeId, overflowPx,
      clipped: ['hidden', 'clip'].includes(getComputedStyle(parent).overflow),
    })
  }
  const measurements = inspect.map((nodeId, index): Measurement => {
    const el = nodeId === id ? frame : frame.querySelector<HTMLElement>(selector(nodeId))
    if (!el) return { id: nodeId, status: 'not_rendered' }
    const rect = boxOf(el), css = getComputedStyle(el)
    const result: Measurement = { id: nodeId, type: el.dataset.penType, status: 'measured',
      bounds: { x: round(rect.x - box.x), y: round(rect.y - box.y), width: round(rect.width), height: round(rect.height) },
      color: css.color, backgroundColor: css.backgroundColor, borderRadius: css.borderRadius, boxShadow: css.boxShadow.slice(0, 512) }
    if (css.backgroundImage !== 'none') result.backgroundImage = css.backgroundImage.includes('url(') ? 'image' : css.backgroundImage.slice(0, 512)
    if (css.opacity !== '1') result.opacity = css.opacity
    if (result.type === 'text') {
      el.dataset.reviewFont = String(index)
      result.font = { family: css.fontFamily.slice(0, 384), size: css.fontSize, weight: css.fontWeight,
        style: css.fontStyle, lineHeight: css.lineHeight, letterSpacing: css.letterSpacing }
    }
    return result
  })
  // Hide overlapping siblings without removing them from flex layout. Preserve ancestor clipping and paint.
  frame.dataset.reviewTarget = ''
  for (let parent = frame.parentElement; parent && parent !== stage; parent = parent.parentElement) parent.dataset.reviewAncestor = ''
  const scale = Math.min(1, tile.width / box.width, tile.height / box.height)
  stage.style.transform = `matrix(${scale},0,0,${scale},${-box.x * scale},${-box.y * scale})`
  return { size: [round(box.width), round(box.height)], capture: [Math.max(1, Math.ceil(box.width * scale)), Math.max(1, Math.ceil(box.height * scale))],
    nodesChecked, nodesOmitted: 1 + descendants.length - nodesChecked, issues: [...references, ...text, ...layout].slice(0, issueLimit), issueCount, measurements }
}

async function platformFonts(session: CDPSession, measurements: Measurement[]) {
  const { root } = await session.send('DOM.getDocument', { depth: 0 })
  for (const [index, measurement] of measurements.entries()) {
    if (!measurement.font) continue
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: `[data-review-font="${index}"]` })
    if (!nodeId) continue
    const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
    measurement.font.renderedFonts = fonts.filter(font => font.glyphCount > 0).slice(0, 8)
      .map(font => ({ family: font.familyName, postScriptName: font.postScriptName }))
  }
}

function unavailable(frame: Frame, message: string): Tile {
  return { report: { id: frame.id, name: frame.name, status: 'unavailable', size: null, nodesChecked: 0, nodesOmitted: 0,
    issueCount: 1, issues: [{ kind: 'preview_unavailable', nodeId: frame.id, message: message.slice(0, 384) }],
    ...(frame.inspect.length && { measurements: frame.inspect.map(id => ({ id, status: 'not_rendered' as const })) }) } }
}

// Runs in Chromium. The card layout and line breaks come from the DOM. Encoding a detached
// software canvas avoids the viewport compositor, which can repeat scanlines even in short captures.
function drawContactSheet(): string {
  const main = document.querySelector('main')!, canvas = document.createElement('canvas')
  canvas.width = main.offsetWidth
  canvas.height = main.offsetHeight
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true })!
  context.fillStyle = getComputedStyle(main).backgroundColor
  context.fillRect(0, 0, canvas.width, canvas.height)
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

  function label(element: HTMLElement) {
    const text = element.firstChild
    if (!text?.textContent) return
    const css = getComputedStyle(element), box = element.getBoundingClientRect()
    const top = box.y + parseFloat(css.paddingTop), left = box.x + parseFloat(css.paddingLeft)
    const width = box.right - left - parseFloat(css.paddingRight)
    context.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`
    context.fillStyle = css.color
    const metrics = context.measureText('M')
    const lineHeight = parseFloat(css.lineHeight) || metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent
    const lineCount = Math.max(1, Math.round((box.bottom - top - parseFloat(css.paddingBottom)) / lineHeight))
    const baseline = Math.round(top + (lineHeight + metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2)
    const lines: string[][] = [], range = document.createRange()
    let truncated = false
    for (const { segment, index } of graphemes.segment(text.textContent)) {
      range.setStart(text, index)
      range.setEnd(text, index + segment.length)
      const glyph = range.getBoundingClientRect()
      const line = Math.max(0, Math.floor((glyph.y + glyph.height / 2 - top) / lineHeight))
      if (line >= lineCount || index >= 4096) { truncated = true; break }
      if (glyph.height) (lines[line] ??= []).push(segment)
    }
    lines.forEach((parts, i) => {
      if (truncated && i === lines.length - 1) {
        while (parts.length && context.measureText(parts.join('') + '…').width > width) parts.pop()
        parts.push('…')
      }
      context.fillText(parts.join('').replace(/\s+/gu, ' ').trim(), left, baseline + i * lineHeight)
    })
  }

  for (const card of main.querySelectorAll('article')) {
    const box = card.getBoundingClientRect(), css = getComputedStyle(card), radius = parseFloat(css.borderRadius)
    context.fillStyle = css.borderColor
    context.beginPath()
    context.roundRect(box.x, box.y, box.width, box.height, radius)
    context.fill()
    context.fillStyle = css.backgroundColor
    context.beginPath()
    context.roundRect(box.x + 1, box.y + 1, box.width - 2, box.height - 2, radius - 1)
    context.fill()
    const figure = card.querySelector('figure')!, area = figure.getBoundingClientRect(), panel = getComputedStyle(figure)
    context.fillStyle = panel.outlineColor
    context.fillRect(area.x - 1, area.y - 1, area.width + 2, area.height + 2)
    context.fillStyle = panel.backgroundColor
    context.fillRect(area.x, area.y, area.width, area.height)
    const image = figure.querySelector('img')
    if (image) {
      const { x, y } = image.getBoundingClientRect()
      context.drawImage(image, Math.round(x), Math.round(y))
    }
    card.querySelectorAll<HTMLElement>('h2,code,small,figure span').forEach(label)
  }
  return canvas.toDataURL('image/png').split(',')[1]!
}

async function contactSheet(page: Page, tiles: Tile[]) {
  const columns = tiles.length === 3 ? 3 : Math.min(4, Math.ceil(Math.sqrt(tiles.length)))
  await page.setContent(`<!doctype html><meta charset="utf-8"><title>Frame review</title><style>
    * { box-sizing:border-box } body { margin:0; font:16px system-ui,sans-serif; color:#18202a }
    main { display:grid; width:max-content; grid-template-columns:repeat(${columns},max-content); padding:16px; gap:14px; background:#e9edf0 }
    article { width:${TILE.width + 26}px; padding:12px; background:white; border:1px solid #ced4d9; border-radius:6px }
    h2, code { margin:0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; overflow-wrap:anywhere }
    h2 { font-size:19px; line-height:25px; font-weight:650 } header { min-height:55px; margin-bottom:8px }
    p { display:flex; gap:12px; align-items:baseline; justify-content:space-between; margin:5px 0 0 }
    code, small { font:13px/18px ui-monospace,monospace; color:#475569 } small { flex:none }
    figure { width:${TILE.width}px; height:${TILE.height}px; margin:0; display:grid; place-items:center; background:#f4f6f8; outline:1px solid #e1e5e9 }
    img { display:block } figure span { padding:18px; font-size:14px; color:#475569 }
  </style><main></main>`)
  // Use textContent for board-authored labels. Only our captured PNGs become image sources.
  await page.evaluate(async rows => {
    const main = document.querySelector('main')!
    const images: HTMLImageElement[] = []
    for (const { name, id, size, image, error } of rows) {
      const article = document.createElement('article'), header = document.createElement('header')
      const title = document.createElement('h2'), info = document.createElement('p'), code = document.createElement('code')
      title.textContent = name || 'Unnamed frame'
      code.textContent = id
      info.append(code)
      if (size) {
        const dimensions = document.createElement('small')
        dimensions.textContent = `${size[0]} × ${size[1]}`
        info.append(dimensions)
      }
      header.append(title, info)
      const figure = document.createElement('figure')
      if (image) {
        const img = document.createElement('img')
        img.src = `data:image/png;base64,${image}`
        images.push(img)
        figure.append(img)
      } else {
        const label = document.createElement('span')
        label.textContent = error
        figure.append(label)
      }
      article.append(header, figure)
      main.append(article)
    }
    await Promise.all(images.map(img => img.decode()))
    await document.fonts.ready
  }, tiles.map(({ report, image }) => ({ id: report.id, name: report.name, size: report.size, image, error: report.issues[0]?.message ?? 'Preview unavailable' })))
  return Buffer.from(await page.evaluate(drawContactSheet), 'base64')
}

export async function reviewFrames(root: string, args: JsonObject, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (typeof args.file_path !== 'string') throw new Error('file_path must be an absolute .pen path.')
  const out = args.output_path, expected = args.expected_revision
  if (typeof out !== 'string' || !isAbsolute(out) || extname(out).toLowerCase() !== '.png') throw new Error('Use an unused absolute .png output path.')
  if (typeof expected !== 'string' || !revisionPattern.test(expected)) throw new Error('Pass the inspected saved revision as expected_revision.')
  const frameIds = idList(args.frame_ids, 'frame_ids', 40)
  const inspectIds = args.inspect_node_ids === undefined ? [] : idList(args.inspect_node_ids, 'inspect_node_ids', 20)
  const { requested, file } = await designPath(args.file_path)
  const { data, revision } = await loadReferenceDocument(file)
  if (revision !== expected) throw new RevisionConflict()
  const groups = groupFrames(data, frameIds, inspectIds)
  const occupied = () => new Error(`PNG already exists: ${out}. Choose another output path.`)
  await lstat(out).then(() => { throw occupied() }, error => { if (errorCode(error) !== 'ENOENT') throw error })
  const chrome = await findChrome()
  if (!chrome) throw new Error('Frame review requires a local Chrome or Chromium installation.')
  const observed = new ObservedResources()
  const issueLimit = Math.min(8, Math.floor(80 / frameIds.length))
  const helper = await browserHelper(root)
  const { png, frames } = await helper.withReviewPage(chrome, frameIds.length, async page => {
    const tiles = new Map<string, Tile>()
    let fonts: CDPSession | undefined
    for (const group of groups) {
      signal?.throwIfAborted()
      let html: string
      const imageErrors: string[] = []
      try {
        html = renderHtml(root, data, file, { id: group.rootId, annotateNodes: true, variantSelections: group.variants,
          onResource: observed.observe, extraCss: REVIEW_CSS, imageUrl(url, directory) {
            try { return assetUrl(url, directory, observed.observe) }
            catch (error) {
              const index = imageErrors.push(readErrorMessage(error).slice(0, 384)) - 1
              return `${MISSING_IMAGE_MARKER}${index}`
            }
          } }).html
      } catch (error) {
        for (const frame of group.frames) tiles.set(frame.id, unavailable(frame, readErrorMessage(error)))
        continue
      }
      await page.setContent(html, { waitUntil: 'load', timeout: 14000 })
      await page.evaluate(async () => { await document.fonts.ready })
      for (const frame of group.frames) {
        signal?.throwIfAborted()
        const result = await page.evaluate(inspectFrame, { id: frame.id, inspect: frame.inspect, tile: TILE, issueLimit, nodeLimit: NODE_LIMIT, imageErrors,
          imageMarker: MISSING_IMAGE_MARKER })
        if ('unavailable' in result) { tiles.set(frame.id, unavailable(frame, result.unavailable)); continue }
        const { capture: [width, height], measurements, ...report } = result
        if (measurements.some(item => item.font)) {
          if (!fonts) {
            fonts = await page.context().newCDPSession(page)
            await fonts.send('DOM.enable')
            await fonts.send('CSS.enable')
          }
          await platformFonts(fonts, measurements)
        }
        const image = await page.screenshot({ clip: { x: 0, y: 0, width, height }, animations: 'disabled', timeout: 14000 })
        tiles.set(frame.id, { image: image.toString('base64'), report: { id: frame.id, name: frame.name, status: 'rendered', ...report,
          ...(measurements.length && { measurements }) } })
      }
    }
    const ordered = frameIds.map(id => tiles.get(id)!)
    return { png: await contactSheet(page, ordered), frames: ordered.map(tile => tile.report) }
  }, signal)
  const size = pngSize(png)
  const resources = observed.state()
  signal?.throwIfAborted()
  await mkdir(dirname(out), { recursive: true })
  const folder = await mkdtemp(join(dirname(out), '.penx-review-'))
  try {
    const draft = join(folder, 'review.png')
    await writeFile(draft, png, { flag: 'wx', mode: 0o600 })
    await withStorageLock(async () => {
      const currentResources = new ObservedResources()
      resources.paths.forEach(currentResources.observe)
      if (currentResources.state().fingerprint !== resources.fingerprint) throw new Error('A referenced local resource changed during review. Retry with its current contents.')
      if ((await designPath(requested)).file !== file) throw new RevisionConflict()
      const source = await openSavedFile(file, true).catch(() => { throw new RevisionConflict() })
      const current = await source.readFile().finally(() => source.close())
      if (revisionOf(current) !== revision) throw new RevisionConflict()
      signal?.throwIfAborted()
      await link(draft, out).catch(error => { if (errorCode(error) === 'EEXIST') throw occupied(); throw error })
    })
  } finally { await rm(folder, { recursive: true, force: true }) }
  const issueCount = frames.reduce((sum, frame) => sum + frame.issueCount, 0)
  const omittedIssues = frames.reduce((sum, frame) => sum + frame.issueCount - frame.issues.length, 0)
  const nodesOmitted = frames.reduce((sum, frame) => sum + frame.nodesOmitted, 0)
  return { ok: true as const, engine: 'css-preview' as const, file, revision, out, size, frames,
    summary: { frameCount: frames.length, unavailableFrames: frames.filter(frame => frame.status === 'unavailable').length, issueCount, omittedIssues, nodesOmitted },
    scope: 'Chromium CSS preview of the saved frames. Checks cover component references, offline image fills, text boxes and frame bounds. Overhang can be intentional. Bounds and overflow use CSS pixels. Inspection coordinates use the nearest requested frame as their origin.' }
}
