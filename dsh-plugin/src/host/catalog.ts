import { createHash } from 'node:crypto'
import { readFileSync, statSync, type BigIntStats } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { stylePreview as renderStylePreview } from '../render/thumbnail'
import { readDesign } from '../design-storage'
import { isObject, parseExactDocument, requireUniqueKeys } from '../mcp-document'
import { pencilAsset } from '../pencil-resources'
import { BridgeError, exists } from './shared'
import { blueprint, legacyStyles, styledDraft, stylePlatforms, type StyleEntry } from './style-presets'
import { unavailable } from './workspace'

interface SystemEntry {
  id: string
  name: string
  file?: string
  preferLibrary?: boolean
  preview?: string
  folder?: string
  featuredRank?: number
}

const pencilTheme = {
  id: 'pencil-theme',
  name: 'Pencil 主题',
  file: 'pencil-theme/Pencil 主题.lib.pen',
  preview: 'pencil-theme/Pencil 主题 · 封面.png',
  folder: '白灰工作区与界面组件',
  featuredRank: 0,
} satisfies SystemEntry

const libraries: readonly SystemEntry[] = [
  { id: 'halo', name: 'Halo' },
  { id: 'lunaris', name: 'Lunaris' },
  { id: 'nitro', name: 'Nitro' },
  { id: 'shadcn', name: 'shadcn/ui', preferLibrary: true, preview: 'design-kit/reference-shadcn.png', folder: '组件与表单变体', featuredRank: 2 },
  { id: 'heroui', name: 'HeroUI', preview: 'design-kit/reference-heroui.png', folder: '仪表盘示例', featuredRank: 1 },
  pencilTheme,
  { ...blueprint, preview: 'design-kit/penx-blueprint-system.png', folder: 'PenX 组件与三端样例', featuredRank: 0 },
]

function systemAssetPath(root: string, entry: SystemEntry, path: string) {
  const bundled = join(root, path)
  return entry === pencilTheme && !exists(bundled) ? join(root, '..', path) : bundled
}

export function pencilThemeLibraryPath(root: string) {
  return realpath(systemAssetPath(root, pencilTheme, pencilTheme.file)).catch(() => undefined)
}

function systemPreviewPath(root: string, entry: SystemEntry) {
  const { id, preview } = entry
  const local = preview && systemAssetPath(root, entry, preview)
  if (local && exists(local)) return local
  return pencilAsset(root, `editor/images/design-kit-${id}.png`)
}

async function systemSource(root: string, entry: SystemEntry) {
  if (entry.file) {
    const file = systemAssetPath(root, entry, entry.file)
    if (exists(file)) return file
  }
  const library = pencilAsset(root, `data/${entry.id}.lib.pen`)
  if (entry.preferLibrary && library) return library
  const example = pencilAsset(root, `data/pencil-${entry.id}.pen`)
  const doc = example ? await readDesign(example).catch(() => null) : null
  const hasExamples = Array.isArray(doc?.data.children) && doc.data.children.some(item =>
    isObject(item) && item.type === 'frame' && item.name === 'dashboard-utility' && typeof item.id === 'string')
  return hasExamples ? example : library
}

async function designSystemEntry(root: string, entry: SystemEntry) {
  const { id, name, featuredRank, folder = '组件库与示例' } = entry
  const source = await systemSource(root, entry)
  if (!source) return null
  return { id, name, folder, previewVersion: id, source,
    ...(featuredRank !== undefined && { featuredRank }),
    ...(systemPreviewPath(root, entry) && { previewUrl: `/v1/design-system-preview/${id}` }) }
}

export async function designSystems(root: string) {
  const entries = await Promise.all(libraries.map(library => designSystemEntry(root, library)))
  return entries.filter(entry => entry !== null)
}

export async function designSystem(root: string, id: string) {
  const library = libraries.find(entry => entry.id === id)
  const system = library && await designSystemEntry(root, library)
  if (!system) throw new BridgeError(400, '这个设计系统在本机不可用。')
  return system
}

export async function readSystemPreview(root: string, id: string) {
  const library = libraries.find(entry => entry.id === id)
  const file = library && systemPreviewPath(root, library)
  return file ? readFile(file).catch(() => null) : null
}

export async function systemThumbnail(root: string, id: string) {
  await designSystem(root, id)
  const image = await readSystemPreview(root, id)
  return image ? { state: 'ready', version: id, image: image.toString('base64') } : unavailable()
}

const featuredStyles = [
  ['minimalistic-swiss-7', '简洁信息页'],
  ['annotated-lookbook', '图文批注'],
  ['product-data-grid-amber-night', '深色数据表格'],
] as const
const styleDetails = new Map([
  ['blueprint-technical-warm-parchment', { appearance: 'light', fit: '技术说明、注释和流程图' }],
  ['anchored-ribbon-grid-prismatic-white', { appearance: 'light', fit: '浅色产品介绍、标题与视觉并列的版面' }],
  ['blueprint-technical-fern-journal', { appearance: 'mixed', fit: '技术数据、注释与绿系强调色' }],
  ['editorial-scientific-fern-journal', { appearance: 'mixed', fit: '科学叙事、图文与数据交替的章节' }],
  ['swiss-type-atlas', { appearance: 'mixed', fit: '强排版、大字号层级与简洁分栏' }],
  ['product-data-grid-amber-night', { appearance: 'dark', fit: '深色高对比、数据模块和技术产品' }],
])
const byRoot = new Map<string, { index: string; signature: string; entries: Map<string, StyleEntry> }>()
const quoted = '"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"'
const parameters = `(?:\\w+:${quoted},?)*`
const stylePattern = new RegExp(`\\{name:(${quoted}),style:(${quoted}),thumbnailWeb:(${quoted}),thumbnailWebApp:(${quoted}),thumbnailMobile:(${quoted}),params:\\{(${parameters})\\}\\}`, 'g')
const parseString = (value: string) => JSON.parse(value) as string

function stylePreviews(root: string, editor: string, paths: string[]) {
  const previews: Record<string, string> = {}
  for (const [index, platform] of stylePlatforms.entries()) {
    const file = paths[index]!
    if (!file.startsWith(`images/styles/${platform}/`) || !file.endsWith('.webp') || file.split('/').length !== 4) continue
    const local = join(editor, file)
    const path = exists(local) ? local : pencilAsset(root, `editor/${file}`)
    if (path) previews[platform] = path
  }
  return previews
}

function elevationData(source: string, key: string) {
  const prefix = JSON.stringify(key) + ':'
  const start = source.indexOf(prefix + '{"shadow.sm":')
  if (start < 0) return undefined
  const tokens = new RegExp(`${quoted}|\\b[A-Za-z_$][\\w$]*(?=:)|[{}]`, 'g')
  tokens.lastIndex = start + prefix.length
  let position = tokens.lastIndex
  let depth = 0
  let result = ''
  for (let match = tokens.exec(source); match; match = tokens.exec(source)) {
    const token = match[0]
    result += source.slice(position, match.index) + (/^[A-Za-z_$]/.test(token) ? JSON.stringify(token) : token)
    position = tokens.lastIndex
    if (token === '{') depth++
    if (token === '}' && --depth === 0) return JSON.parse(result) as unknown
  }
}

function indexSignature(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function readStyleSource(index: string, size: bigint) {
  if (size !== 11_105_173n) return readFileSync(index, 'utf8')
  const bytes = readFileSync(index)
  // These UTF-8 byte ranges cover the guides/tokens and the style rows, respectively.
  // Verify the very same bytes we decode. Other Pencil builds use the full parser.
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest === 'af3d8e3223f12151ab74546592ea10a854c2efc8c3db3ce6d61b66020e2a522a') {
    return bytes.toString('utf8', 6_341_385, 6_911_524) + '\n' + bytes.toString('utf8', 8_512_645, 8_553_884)
  }
  return bytes.toString('utf8')
}

function parseStyles(root: string, editor: string, source: string) {
  const entries = new Map<string, StyleEntry>()
  const palettePattern = new RegExp(`(${quoted}):(\\{(?:"[a-z]+\\.[\\w-]+":${quoted},?)+\\})`, 'g')
  const radiusPattern = new RegExp(`(${quoted}):(\\{(?:"rounded\\.[\\w-]+":\\d+,?)+\\})`, 'g')
  const parseMap = <T extends string | number>(pattern: RegExp) => new Map([...source.matchAll(pattern)].map(match =>
    [parseString(match[1]!), JSON.parse(match[2]!) as Record<string, T>]))
  const palettes = parseMap<string>(palettePattern)
  const radii = parseMap<number>(radiusPattern)
  const guidePattern = new RegExp(`(${quoted}):\\{content:` + '`([^`\\\\]*(?:\\\\.[^`\\\\]*)*)`', 'gs')
  const guides = new Map([...source.matchAll(guidePattern)].map(match => [
    parseString(match[1]!), match[2]!.replace(/\\([`\\$])/gu, '$1').trim(),
  ]))
  const elevations = new Map<string, unknown>()
  for (const match of source.matchAll(stylePattern)) {
    const paths = match.slice(3, 6).map(parseString)
    const id = basename(paths[0]!, '.webp').replace(/-web$/, '')
    const params: Record<string, string> = Object.fromEntries([...match[6]!.matchAll(new RegExp(`(\\w+):(${quoted})`, 'g'))]
      .map(pair => [pair[1]!, parseString(pair[2]!)]))
    const entry: StyleEntry = { id, name: parseString(match[1]!), style: parseString(match[2]!), params,
      previews: stylePreviews(root, editor, paths), ...styleDetails.get(id) }
    const guide = guides.get(entry.style)
    if (guide) entry.guide = guide
    const palette = params.colorPalette ? palettes.get(params.colorPalette) : undefined
    const radius = params.roundness ? radii.get(params.roundness) : undefined
    if (palette) entry.palette = palette
    if (radius) entry.radius = radius
    if (params.elevation) {
      if (!elevations.has(params.elevation)) elevations.set(params.elevation, elevationData(source, params.elevation))
      const elevation = elevations.get(params.elevation)
      if (elevation !== undefined) entry.elevation = elevation
    }
    const rank = featuredStyles.findIndex(([featuredId]) => featuredId === id)
    const featured = featuredStyles[rank]
    if (featured) {
      entry.featuredRank = rank
      entry.useCase = featured[1]
    }
    entries.set(id, entry)
  }
  return entries
}

export function styles(root: string) {
  const index = pencilAsset(root, 'editor/assets/index.js')
  const old = byRoot.get(root)
  if (index) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let source: string
      let signature: string
      try {
        const stat = statSync(index, { bigint: true })
        signature = indexSignature(stat)
        if (old?.index === index && old.signature === signature) return old.entries
        source = readStyleSource(index, stat.size)
        if (indexSignature(statSync(index, { bigint: true })) !== signature) continue
      } catch { break }
      let entries: Map<string, StyleEntry>
      try { entries = parseStyles(root, dirname(dirname(index)), source) }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error
        entries = new Map() // Retry malformed data when this file changes.
      }
      byRoot.set(root, { index, signature, entries })
      return entries
    }
  }
  byRoot.delete(root)
  return new Map<string, StyleEntry>()
}

function findStyle(root: string, id: string) {
  const indexed = styles(root).get(id)
  if (indexed) return indexed
  const entry = legacyStyles.find(style => style.id === id)
  if (!entry || (entry.draftTemplate && !exists(join(root, entry.draftTemplate.file)))) return
  const previews: Record<string, string> = {}
  for (const platform of stylePlatforms) {
    const slug = entry.draftTemplate ? `${entry.id}-${platform}` : entry.id
    const file = join(root, 'style-previews', `${slug}.webp`)
    if (exists(file)) previews[platform] = file
  }
  return { ...entry, previews }
}

export function styleContext(root: string, id: string) {
  const style = findStyle(root, id)
  if (!style) throw new BridgeError(400, '这个风格在本机目录中不可用。')
  return style
}

function styleIndexRow({ id, name, style, palette }: StyleEntry) {
  return { id, name, style, primaryColor: palette?.['accent.primary'] ?? null }
}

export function searchStyleIndex(root: string, query: string) {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
  const words = normalize(query).trim().split(/\s+/u).filter(Boolean)
  return [...styles(root).values()].flatMap(entry => {
    const row = styleIndexRow(entry)
    if (!words.length) return [row]
    const searchable = normalize([row.id, row.name, row.style, row.primaryColor, entry.useCase, entry.appearance, entry.fit, entry.params.colorPalette].join(' '))
    return words.every(word => searchable.includes(word)) ? [row] : []
  })
}

export function compactStyleTokens(entry: StyleEntry) {
  const { params, palette, radius, elevation, useCase, appearance, fit } = entry
  return { ...styleIndexRow(entry), params, palette, radius, elevation, useCase, appearance, fit }
}

export async function readTemplate(file: string) {
  const document = parseExactDocument((await readDesign(file)).raw)
  requireUniqueKeys(document)
  return document.data
}

export async function styleDraft(root: string, entry: StyleEntry, platform: unknown = 'web') {
  const selected = stylePlatforms.find(value => value === platform)
  if (!selected) throw new BridgeError(400, 'style_platform must be web, web-app, or mobile')
  if (!entry.draftTemplate) return styledDraft(entry)
  const { file, frames } = entry.draftTemplate
  const data = await readTemplate(join(root, file))
  const frame = Array.isArray(data.children) && data.children.find(child =>
    isObject(child) && child.type === 'frame' && child.id === frames[selected])
  if (!isObject(frame)) throw new BridgeError(500, '这个风格的起始画框不可用。')
  return { ...data, children: [{ ...frame, x: 0, y: 0 }] }
}

function stylePreviewPath(entry: StyleEntry | undefined, platform: string) {
  const previews = entry?.previews
  return previews && Object.hasOwn(previews, platform) ? previews[platform] : undefined
}

export async function stylePreview(root: string, id: string, platform: string) {
  const entry = styleContext(root, id)
  if (entry.source !== 'bundled') return renderStylePreview(root, stylePreviewPath(entry, platform))
  const image = await readStylePreview(root, id, platform)
  return image ? { state: 'ready' as const, image: image.toString('base64') } : unavailable()
}

export async function readStylePreview(root: string, id: string, platform: string) {
  const file = stylePreviewPath(findStyle(root, id), platform)
  return file ? readFile(file).catch(() => null) : null
}
