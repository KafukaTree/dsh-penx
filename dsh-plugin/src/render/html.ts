import { layoutPageCanvases } from '../design/pages'
import { isObject, pythonTruthy, type JsonObject } from '../mcp-document'
import { assetUrl, fontFace, LucideIcons } from './assets'
import { RenderDocument } from './html/source'
import { genericFontStack, namedFontFamily, shadowCss } from './html/style'

const FONT_STACK = "'InterDisplay', 'Inter', -apple-system, 'SF Pro Text', 'Helvetica Neue', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', Arial, sans-serif"
const CSP = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; media-src data:; base-uri 'none'; form-action 'none'"
const JUSTIFY: Record<string, string> = { start: 'flex-start', center: 'center', end: 'flex-end', space_between: 'space-between', space_around: 'space-around' }
const ALIGN: Record<string, string> = { start: 'flex-start', center: 'center', end: 'flex-end' }
const IMAGE_SIZES: Record<string, string> = { cover: 'cover', contain: 'contain', stretch: '100% 100%' }

type Size = [number, number]
export interface HtmlOptions {
  id?: string
  theme?: Record<string, string>
  bg?: string
  noIcons?: boolean
  extraCss?: string
  onResource?: (file: string) => void
  annotateNodes?: boolean
  variantSelections?: ReadonlyMap<string, string>
  imageUrl?: (url: unknown, directory?: string) => string
  vector?: (node: JsonObject, svg: string, available: boolean) => string
}

import { escapeHtml, number, round, decimal, boxLength, color, div, object, nodeChildren, findNode, position, transforms, pathBounds } from './html/geometry'
export { round } from './html/geometry'

export class Renderer {
  readonly document: RenderDocument
  private readonly icons: LucideIcons | undefined
  private instancePrefix = ''

  constructor(root: string, data: JsonObject, file: string | undefined, private readonly options: HtmlOptions) {
    this.document = new RenderDocument(data, file, options.theme, options.onResource)
    if (!options.noIcons) this.icons = new LucideIcons(root)
  }

  private resolve(value: unknown): unknown {
    return this.document.resolve(value)
  }

  private length(value: unknown): string | undefined {
    const resolved = this.resolve(value)
    if (typeof resolved === 'number') return `${resolved}px`
    if (typeof resolved === 'string' && /^fill_container(?:\(\d+(?:\.\d+)?\))?$/u.test(resolved)) return '100%'
  }

  private fill(value: unknown): string | undefined {
    const fill = this.resolve(value)
    if (typeof fill === 'string') return color(fill)
    if (Array.isArray(fill)) return fill.map(item => this.fill(item)).filter(Boolean).reverse().join(', ') || undefined
    if (!isObject(fill) || fill.enabled === false) return undefined
    switch (fill.type) {
      case 'color':
        return color(fill.color === undefined ? '#000000' : fill.color)
      case 'gradient': {
        const colors = Array.isArray(fill.colors) && fill.colors.length ? fill.colors : [
          { color: '#888888', position: 0 }, { color: '#CCCCCC', position: 1 },
        ]
        const percent = (value: unknown, fallback: number) => decimal(number(value, fallback) * 100, 2)
        const stops = colors.map((value, i) => {
          const stop = object(value)
          const position = this.resolve(stop.position === undefined ? i / Math.max(1, colors.length - 1) : stop.position)
          return `${color(this.resolve(stop.color ?? '#888888'))} ${percent(position, 0)}%`
        }).join(', ')
        if (fill.gradientType === 'radial') {
          const center = object(fill.center)
          const size = object(fill.size)
          return `radial-gradient(ellipse ${percent(size.width, 1)}% ${percent(size.height, 1)}% at ${percent(center.x, 0.5)}% ${percent(center.y, 0.5)}%, ${stops})`
        }
        const rotation = -number(this.resolve(fill.rotation === undefined ? 180 : fill.rotation))
        const angle = decimal((rotation % 360 + 360) % 360, 2)
        if (fill.gradientType === 'angular') return `conic-gradient(from ${angle}deg, ${stops})`
        return `linear-gradient(${angle}deg, ${stops})`
      }
      case 'image': {
        const url = this.resolve(fill.url || '')
        if (!url) return undefined
        const size = Object.hasOwn(IMAGE_SIZES, String(fill.mode)) ? IMAGE_SIZES[String(fill.mode)] : 'cover'
        const dir = this.document.imageDirectory(fill)
        const resource = this.options.imageUrl ? this.options.imageUrl(url, dir) : assetUrl(url, dir, this.options.onResource)
        return `url(${resource}) center center / ${size} no-repeat`
      }
      case 'mesh_gradient': {
        const colors = Array.isArray(fill.colors) && fill.colors.length ? fill.colors : ['#DDD', '#999']
        return `linear-gradient(135deg, ${color(this.resolve(colors[0]))}, ${color(this.resolve(colors.at(-1)))})`
      }
      case 'shader':
        return 'repeating-linear-gradient(45deg, #ccc 0 8px, #eee 8px 16px)'
    }
  }

  private common(node: JsonObject, background = true): string[] {
    const style: string[] = []
    const width = this.length(node.width)
    const height = this.length(node.height)
    if (width) style.push(`width: ${width}`)
    if (height) style.push(`height: ${height}`)
    if (node.layout === 'horizontal' || node.layout === 'vertical') {
      style.push('display: flex', `flex-direction: ${node.layout === 'vertical' ? 'column' : 'row'}`)
      if (node.gap != null) style.push(`gap: ${number(this.resolve(node.gap))}px`)
      const padding = boxLength(this.resolve(node.padding), true)
      if (padding) style.push(`padding: ${padding}`)
      const justify = String(node.justifyContent)
      const align = String(node.alignItems)
      style.push(`justify-content: ${Object.hasOwn(JUSTIFY, justify) ? JUSTIFY[justify] : 'flex-start'}`)
      style.push(`align-items: ${Object.hasOwn(ALIGN, align) ? ALIGN[align] : 'flex-start'}`)
    }
    if (pythonTruthy(node.clip)) style.push('overflow: hidden')
    const radius = boxLength(this.resolve(node.cornerRadius))
    if (radius) style.push(`border-radius: ${radius}`)
    if (background) {
      const fill = this.fill(node.fill)
      if (fill) {
        style.push(`background: ${fill}`)
        if (fill.includes(',')) style.push('background-color: transparent')
      }
    }
    if (node.stroke != null) {
      const width = this.resolve(node.strokeWidth === undefined ? 1 : node.strokeWidth)
      const widthCss = isObject(width) ? ['top', 'right', 'bottom', 'left'].map(side => `${number(width[side])}px`).join(' ') : `${number(width, 1)}px`
      const stroke = this.fill(node.stroke) || '#000000'
      style.push(`border: ${widthCss} ${pythonTruthy(node.strokeDash) ? 'dashed' : 'solid'} ${stroke.includes(',') ? '#000000' : stroke}`, 'box-sizing: border-box')
    }
    const filters: string[] = []
    const shadows: string[] = []
    const effects = Array.isArray(node.effect) ? node.effect : isObject(node.effect) ? [node.effect] : []
    for (const value of effects) {
      const effect = object(this.resolve(value))
      if (effect.enabled === false) continue
      if (effect.type === 'blur' && number(effect.radius === undefined ? 4 : effect.radius)) {
        filters.push(`blur(${number(effect.radius === undefined ? 4 : effect.radius)}px)`)
      }
      const shadow = shadowCss(effect)
      if (shadow) shadows.push(shadow)
      if (effect.type === 'shader') filters.push('saturate(1.05)')
    }
    if (shadows.length) style.push(`box-shadow: ${shadows.join(', ')}`)
    if (filters.length) style.push(`filter: ${filters.join(', ')}`)
    if (node.opacity != null && number(node.opacity, 1) !== 1) style.push(`opacity: ${number(node.opacity)}`)
    style.push(...transforms(node, false), ...position(node))
    return style
  }

  private shapeSize(node: JsonObject, width: number, height: number): string[] {
    return [`width: ${this.length(node.width) || `${width}px`}`, `height: ${this.length(node.height) || `${height}px`}`]
  }

  private children(node: JsonObject, absolute = false): string {
    return nodeChildren(node).map(child => {
      if (child.layoutPosition === 'absolute' || absolute || (node.layout === undefined || node.layout === 'none')) {
        return this.renderNode({ ...child, layoutPosition: 'absolute' })
      }
      const { layoutPosition: _position, ...flexChild } = child
      return this.renderNode(flexChild)
    }).join('')
  }

  renderNode(input: JsonObject, instanceId?: string): string {
    return this.document.withTheme(input.theme, () => {
      const node = this.document.resolveNode(input)
      const id = instanceId ?? this.instancePrefix + String(node.id ?? '')
      if (node.enabled === false) return ''
      if (node.type === 'ref') return this.ref(node, id)
      if (node.type === 'variants') {
        const variants = nodeChildren(node)
        const selected = !this.document.inInstance && this.options.variantSelections?.get(String(node.id))
        const variant = (selected && variants.find(child => child.id === selected)) || variants[0]
        if (variant) return this.renderNode(variant)
      }
      return this.annotate(this.draw(node), id, node.type)
    })
  }

  private annotate(html: string, id: string, type: unknown, extra = ''): string {
    if (!this.options.annotateNodes) return html
    const attrs = ` data-pen-node-id="${escapeHtml(id)}" data-pen-type="${escapeHtml(type)}"${extra}`
    return html.replace(/^<[a-z]+/u, tag => tag + attrs)
  }

  private draw(node: JsonObject): string {
    switch (node.type === undefined ? 'frame' : node.type) {
      case 'frame': {
        if (!Object.hasOwn(node, 'layout')) node.layout = 'horizontal'
        const style = [...this.common(node), 'box-sizing: border-box']
        const id = this.document.inInstance ? '' : escapeHtml(node.id || '')
        return div(style, this.children(node), ` data-name="${escapeHtml(node.name || '')}" data-pen-id="${id}"`)
      }
      case 'group': return div(position(node), this.children(node, true))
      case 'rectangle': return div(this.common(node))
      case 'ellipse': {
        const style = [...this.common(node), 'border-radius: 50%']
        if (node.sweepAngle != null && Math.abs(number(node.sweepAngle)) < 360) style.push('background: transparent', 'border-top-color: transparent')
        return div(style)
      }
      case 'polygon': return this.polygon(node)
      case 'path': return this.path(node)
      case 'text': return this.text(node)
      case 'icon': return this.icon(node)
      case 'icon_font': return this.icon({ ...node, icon: node.iconFontName, library: node.iconFontFamily })
      case 'note': return this.note(node)
      case 'browser':
        return div([
          ...this.shapeSize(node, 400, 300), 'background: #f3f4f6', 'border: 1px solid #d1d5db',
          'border-radius: 8px', 'display: flex', 'align-items: center', 'justify-content: center',
          'color: #6b7280', 'font-size: 12px', ...position(node), ...transforms(node),
        ], `🌐 ${escapeHtml(node.url || '')}`)
      default: return this.placeholder(node)
    }
  }

  private polygon(node: JsonObject): string {
    const count = Math.trunc(number(node.polygonCount === undefined ? 3 : node.polygonCount, 3))
    if (!Number.isFinite(count)) throw new Error('polygonCount must be finite')
    const points: string[] = []
    for (let i = 0; i < count; i++) {
      const angle = -Math.PI / 2 + 2 * Math.PI * i / count
      points.push(`${(50 + 48 * Math.cos(angle)).toFixed(1)},${(50 + 48 * Math.sin(angle)).toFixed(1)}`)
    }
    const fill = escapeHtml(this.fill(node.fill) || '#CCCCCC')
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100%" height="100%" preserveAspectRatio="none"><polygon points="${points.join(' ')}" fill="${fill}"/></svg>`
    return div([...this.shapeSize(node, 100, 100), ...position(node), ...transforms(node)], this.options.vector?.(node, svg, true) ?? svg)
  }

  private path(node: JsonObject): string {
    const geometry = String(node.geometry || '')
    const fill = this.fill(node.fill) || 'none'
    const stroke = node.stroke == null ? undefined : this.fill(node.stroke)
    let width = number(this.resolve(node.strokeWidth === undefined ? 1 : node.strokeWidth), 1)
    let viewBox = Array.isArray(node.viewBox) && node.viewBox.length ? node.viewBox : undefined
    if (!viewBox) {
      const bounds = pathBounds(geometry)
      if (bounds) {
        const [minX, minY, maxX, maxY] = bounds
        viewBox = [minX, minY, Math.max(1e-6, maxX - minX), Math.max(1e-6, maxY - minY)]
      }
    }
    const viewBoxWidth = number(viewBox?.[2], NaN)
    if (!Number.isNaN(viewBoxWidth)) width *= viewBoxWidth / Math.max(1e-6, number(node.width, 100))
    const viewBoxAttr = viewBox ? `viewBox="${escapeHtml(viewBox.join(' '))}"` : ''
    const strokeAttr = stroke ? ` stroke="${escapeHtml(stroke)}" stroke-width="${decimal(width, 3)}"` : ''
    const cap = escapeHtml(node.strokeLinecap ?? 'butt')
    const join = escapeHtml(node.strokeLinejoin ?? 'miter')
    const rule = escapeHtml(node.fillRule ?? 'nonzero')
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${viewBoxAttr} width="100%" height="100%" preserveAspectRatio="none"><path d="${escapeHtml(geometry)}" fill="${escapeHtml(fill)}"${strokeAttr} stroke-linecap="${cap}" stroke-linejoin="${join}" fill-rule="${rule}"/></svg>`
    return div([...this.shapeSize(node, 100, 100), ...position(node), ...transforms(node)], this.options.vector?.(node, svg, Boolean(geometry)) ?? svg)
  }

  private text(node: JsonObject): string {
    const style = this.common(node, false)
    const family = node.fontFamily
    const fallback = typeof family === 'string' && family ? `${namedFontFamily(family)}, ${FONT_STACK}` : FONT_STACK
    style.push(`font-family: ${genericFontStack(family) ?? fallback}`)
    if (node.fontSize != null) style.push(`font-size: ${number(this.resolve(node.fontSize))}px`)
    if (node.fontWeight != null) style.push(`font-weight: ${node.fontWeight}`)
    if (node.lineHeight != null) style.push(`line-height: ${number(this.resolve(node.lineHeight))}`)
    if (node.letterSpacing != null) style.push(`letter-spacing: ${number(this.resolve(node.letterSpacing))}px`)
    const fill = this.fill(node.fill)
    if (fill) style.push(`color: ${fill}`)
    if (node.textAlign) style.push(`text-align: ${node.textAlign}`)
    const growth = node.textGrowth === undefined ? 'auto' : node.textGrowth
    if (growth === 'auto') style.push('white-space: nowrap', 'width: max-content')
    if (growth === 'fixed-width') style.push('white-space: normal', 'word-break: break-word')
    if (String(node.fontStyle).toLowerCase().includes('italic')) style.push('font-style: italic')
    const decoration: string[] = []
    if (pythonTruthy(node.underline)) decoration.push('underline')
    if (pythonTruthy(node.strikethrough)) decoration.push('line-through')
    if (decoration.length) style.push(`text-decoration: ${decoration.join(' ')}`)
    if ((node.textAlignVertical === 'middle' || node.textAlignVertical === 'bottom') && node.height != null) {
      style.push('display: flex', 'flex-direction: column', `justify-content: ${node.textAlignVertical === 'middle' ? 'center' : 'flex-end'}`)
    }
    return div(style, escapeHtml(this.resolve(node.content || '')).replaceAll('\n', '<br/>'))
  }

  private icon(node: JsonObject): string {
    const style = this.common(node, false).filter(value => !value.startsWith('width') && !value.startsWith('height'))
    style.push(...this.shapeSize(node, 24, 24), ...position(node), ...transforms(node))
    const fill = escapeHtml(this.fill(node.fill) || '#111111')
    const content = (node.library === undefined || String(node.library).toLowerCase() === 'lucide') ? this.icons?.get(String(node.icon ?? 'star')) : undefined
    const svg = content
      ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="${fill}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${content}</svg>`
      : `<svg viewBox="0 0 24 24" width="100%" height="100%"><rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="${fill}" stroke-width="1.5" stroke-dasharray="3 3"/></svg>`
    return div(style, this.options.vector?.(node, svg, Boolean(content)) ?? svg)
  }

  private note(node: JsonObject): string {
    const fill = color(this.resolve(node.color === undefined ? '#FEE484' : node.color))
    return div([
      ...this.shapeSize(node, 200, 120), `background: ${fill}`, 'padding: 10px', 'font-size: 13px',
      'color: #333', 'white-space: pre-wrap', 'word-break: break-word', `font-family: ${FONT_STACK}`,
      ...position(node), ...transforms(node),
    ], escapeHtml(node.content || ''))
  }

  private placeholder(node: JsonObject): string {
    const label = escapeHtml(`${node.type ?? '?'}: ${node.name ?? ''}`)
    return div([
      ...this.shapeSize(node, 60, 30), 'border: 1.5px dashed #9ca3af',
      'background: rgba(156,163,175,.08)', 'border-radius: 6px', ...position(node), ...transforms(node),
    ]) + `<span style="position:absolute;font-size:9px;color:#6b7280">${label}</span>`
  }

  private ref(node: JsonObject, id: string): string {
    return this.document.withInstance(node, instance => {
      const previous = this.instancePrefix
      this.instancePrefix = `${id}/`
      try { return this.renderNode(instance, id) } finally { this.instancePrefix = previous }
    }, reason => {
      const attrs = ` data-pen-ref-issue="${reason}" data-pen-ref="${escapeHtml(node.ref ?? '')}"`
      if (reason === 'cycle') return this.annotate(this.placeholder(node), id, node.type, attrs)
      const style = [
        'width: 80px', 'height: 40px', 'border: 1.5px dashed #f59e0b', 'background: rgba(245,158,11,.08)',
        'color: #b45309', 'font-size: 10px', 'display: flex', 'align-items: center', 'justify-content: center', 'border-radius: 6px',
      ]
      if (node.x != null || node.y != null) style.push(...position({ ...node, layoutPosition: 'absolute' }))
      return this.annotate(div(style, escapeHtml(`ref:${node.ref ?? '?'}`)), id, node.type, attrs)
    })
  }
}

export function renderHtml(root: string, data: JsonObject, file?: string, options: HtmlOptions = {}) {
  const renderer = new Renderer(root, data, file, options)
  let size: Size
  let autocrop: boolean
  let content: string
  const pages = layoutPageCanvases(data, options.id, renderer.document)
  if (pages) {
    size = pages.size
    autocrop = pages.autocrop
    content = pages.roots.map(node => renderer.renderNode({ ...node, layoutPosition: 'absolute' })).join('')
  } else if (options.id) {
    const node = findNode(data, options.id)
    if (!node) throw new Error(`node not found: ${options.id}`)
    size = [Math.max(1, round(number(node.width, 1200))), Math.max(1, round(number(node.height, 800)))]
    autocrop = typeof node.height !== 'number'
    content = renderer.renderNode({ ...node, x: 0, y: 0, layoutPosition: 'absolute' })
  } else {
    const roots = nodeChildren(data)
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const node of roots) {
      const x = number(node.x)
      const y = number(node.y)
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x + (typeof node.width === 'number' ? node.width : 800))
      maxY = Math.max(maxY, y + (typeof node.height === 'number' ? node.height : 2400))
    }
    size = roots.length ? [Math.max(1, round(maxX - minX)), Math.max(1, round(maxY - minY))] : [1200, 800]
    autocrop = roots.some(node => typeof node.height !== 'number')
    content = roots.map(node => renderer.renderNode({
      ...node, x: number(node.x) - minX, y: number(node.y) - minY, layoutPosition: 'absolute',
    })).join('')
  }
  const [width, height] = size
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<style>
  ${fontFace(root)}
  html, body { margin: 0; padding: 0; background: ${options.bg || '#ffffff'}; }
  #stage { position: relative; width: ${width}px; height: ${height}px; margin: 0 auto; overflow: hidden; }
  #stage > div { position: absolute; }
  ${options.extraCss ?? ''}
</style></head>
<body><div id="stage" data-autocrop="${autocrop}">${content}</div></body></html>`
  return { html, size, autocrop }
}
