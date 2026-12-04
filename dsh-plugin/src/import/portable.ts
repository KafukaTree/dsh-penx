import { collectIds, isObject, newDocument, newId, PAGE_VERSION, type JsonObject } from '../design/document'
import { convertSvgPaths } from './svg-paths'

type Capture = ReturnType<typeof import('./page-capture').prepareCapture>
type Rect = { x: number; y: number; w: number; h: number }
type Css = Record<string, string>

const px = (value: unknown, fallback = 0) => typeof value === 'string' && /^-?(?:\d+\.?\d*|\.\d+)(?:px)?$/u.test(value)
  ? Math.max(-100_000, Math.min(100_000, parseFloat(value))) : fallback
const clamp = (value: number, max: number) => Math.round(Math.max(0, Math.min(max, value)))
const hex = (value: number) => clamp(value, 255).toString(16).padStart(2, '0')

function color(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  if (/^#[a-f\d]{3,8}$/iu.test(value) && [4, 5, 7, 9].includes(value.length)) {
    const expanded = value.length < 6 ? '#' + [...value.slice(1)].map(char => char.repeat(2)).join('') : value
    return expanded.length === 9 && expanded.endsWith('00') ? undefined : expanded
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)[, ]+\s*(\d+(?:\.\d+)?)[, ]+\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*\.?\d+))?\s*\)$/iu.exec(value)
  if (!rgb) {
    if (value.toLowerCase() === 'black') return '#000000'
    if (value.toLowerCase() === 'white') return '#ffffff'
    return
  }
  const alpha = rgb[4] === undefined ? 255 : clamp(Number(rgb[4]) * 255, 255)
  if (alpha) return '#' + rgb.slice(1, 4).map(channel => hex(Number(channel))).join('') + (alpha === 255 ? '' : hex(alpha))
}

function widthHeight(rect: Rect) {
  return { width: Math.max(0, rect.w), height: Math.max(0, rect.h) }
}

const sides = ['Top', 'Right', 'Bottom', 'Left']
const corners = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft']
const unsupported = ['transform', 'filter', 'backdropFilter', 'clipPath', 'maskImage', 'mixBlendMode']

export function convertPortable(capture: Capture, original?: JsonObject, x = 0, y = 0) {
  const data = original ? structuredClone(original) : newDocument()
  const { snapshot, images, fonts } = capture.payload
  const ids = collectIds(data)
  const assets = new Map([...images, ...fonts].map(asset => [asset.url, asset]))
  const emitted = new Map<string, Buffer>()
  const vectorizedAssets = new Set<string>()
  const warnings = new Set<string>()
  const id = () => { const value = newId(ids); ids.add(value); return value }
  const position = (rect: Rect, parent: Rect) => ({ x: rect.x - parent.x, y: rect.y - parent.y })

  function resource(url: unknown) {
    const asset = typeof url === 'string' ? assets.get(url) : undefined
    if (!asset) return
    const name = asset.url.slice(asset.url.lastIndexOf('/') + 1)
    if (!emitted.has(name)) emitted.set(name, Buffer.from(asset.base64, 'base64'))
    return name
  }

  function textLayer(content: string, rect: Rect, parent: Rect, style: Css, control = false): JsonObject {
    const fontSize = Math.max(1, px(style.fontSize, 16))
    const family = (style.fontFamily || '').split(',')[0]!.trim().replace(/^["']|["']$/gu, '')
    const fontFamily = /^[\p{L}\p{N} ._+-]{1,128}$/u.test(family) ? family : undefined
    const lineHeight = px(style.lineHeight) / fontSize
    const textAlign = ['left', 'center', 'right', 'justify'].includes(style.textAlign ?? '') ? style.textAlign : 'left'
    const decoration = style.textDecorationLine || ''
    const width = Math.max(1, rect.w + (control ? 0 : 1))
    const height = Math.max(1, rect.h)
    return { id: id(), type: 'text', name: control ? 'Control text' : 'Text', content, ...position(rect, parent), width, height,
      textGrowth: 'fixed-width-height', fill: color(style.color) ?? '#111111', fontSize, textAlign,
      ...(control && { textAlignVertical: 'middle' }), ...(fontFamily && { fontFamily }),
      ...(lineHeight > 0 && { lineHeight }), fontWeight: String(px(style.fontWeight, style.fontWeight === 'bold' ? 700 : 400)),
      ...(style.fontStyle?.includes('italic') && { fontStyle: 'italic' }), ...(px(style.letterSpacing) && { letterSpacing: px(style.letterSpacing) }),
      ...(decoration.includes('underline') && { underline: true }), ...(decoration.includes('line-through') && { strikethrough: true }) }
  }

  function paint(source: JsonObject, style: Css, rect: Rect) {
    const fill = color(style.backgroundColor)
    const bg = /^url\("(https:\/\/penx-assets\.invalid\/[\w.-]+)"\)$/u.exec(style.backgroundImage ?? '')
    const url = resource(source.imageSrc ?? bg?.[1])
    const size = style.objectFit || style.backgroundSize
    const mode = size === 'contain' ? 'contain' : size === 'cover' ? 'cover' : 'stretch'
    const paints = url ? [...(fill ? [{ type: 'color', color: fill }] : []), { type: 'image', url, mode }] : fill
    if (url && bg && (style.backgroundRepeat !== 'no-repeat' || !['auto', 'contain', 'cover'].includes(style.backgroundSize ?? 'auto'))) {
      warnings.add('Some CSS background sizing or repetition was approximated.')
    }
    const borderColors = sides.map(side => color(style[`border${side}Color`]))
    const borderWidths = sides.map(side => style[`border${side}Style`] === 'none' ? 0 : Math.max(0, px(style[`border${side}Width`])))
    const stroke = borderColors.find((item, index) => item && borderWidths[index])
    if (stroke && borderColors.some((item, index) => borderWidths[index] && item !== stroke)) warnings.add('Borders with different side colors were approximated.')
    if (sides.some((side, index) => borderWidths[index] && ![undefined, 'solid'].includes(style[`border${side}Style`]))) {
      warnings.add('Some non-solid borders were approximated.')
    }
    const strokeWidth = borderWidths.every(width => width === borderWidths[0]) ? borderWidths[0] : {
      top: borderWidths[0], right: borderWidths[1], bottom: borderWidths[2], left: borderWidths[3],
    }
    const radius = corners.map(corner => {
      const [raw, vertical] = (style[`border${corner}Radius`] ?? '').split(' ')
      if (vertical && vertical !== raw) warnings.add('Elliptical corner radii were approximated.')
      return raw?.endsWith('%') ? Math.min(rect.w, rect.h) * (px(raw.slice(0, -1)) / 100) : px(raw)
    })
    const opacity = px(style.opacity, 1)
    const clip = ['hidden', 'clip', 'auto', 'scroll'].some(value => style.overflowX === value || style.overflowY === value)
    if (unsupported.some(key => style[key] && !['none', 'normal', 'matrix(1, 0, 0, 1, 0, 0)'].includes(style[key]!))) {
      warnings.add('Some CSS transforms, blends or effects were reduced to their captured bounds.')
    }
    const effects: JsonObject[] = []
    if (style.boxShadow && style.boxShadow !== 'none') {
      for (const value of style.boxShadow.split(/,(?![^()]*\))/u)) {
        const rgb = /rgba?\([^)]+\)/u.exec(value)?.[0]
        const offsets = value.replace(rgb ?? '', '').match(/-?(?:\d+\.?\d*|\.\d+)px/gu) ?? []
        const shadow = color(rgb)
        if (offsets.length >= 2 && shadow) effects.push({ type: 'shadow', shadowType: value.includes('inset') ? 'inner' : 'outer',
          color: shadow, offset: { x: px(offsets[0]), y: px(offsets[1]) }, blur: px(offsets[2]), spread: px(offsets[3]) })
        else warnings.add('Some CSS shadows were omitted.')
      }
    }
    return { ...(paints && { fill: paints }), ...(stroke && { stroke, strokeWidth, strokeAlign: 'inside' }),
      ...(radius.some(Boolean) && { cornerRadius: radius.every(value => value === radius[0]) ? radius[0] : radius }),
      ...(effects.length && { effect: effects }), ...(clip && { clip }), ...(opacity >= 0 && opacity < 1 && { opacity }) }
  }

  function layer(source: JsonObject, parent: Rect): JsonObject[] {
    const style = source.style as Css
    if (source.enabled === false || style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return []
    const rect = source.rect as Rect
    const textRect = (source.textRect ?? source.rect) as Rect
    const content = typeof source.text === 'string' && source.text.trim() ? source.text : ''
    if (source.tag === '#text') {
      if (!content) return []
      const lineHeight = style.lineHeight?.endsWith('px') ? px(style.lineHeight) : 0
      // A single Range fragment starts at the font box. Pen text starts at the
      // line box and adds half the leading before drawing the same font box.
      const bounds = source.textBox === 'range-single-line' && lineHeight > 0
        ? { ...textRect, y: textRect.y + (textRect.h - lineHeight) / 2, h: Math.max(textRect.h, lineHeight) }
        : textRect
      return [textLayer(content, bounds, parent, style)]
    }
    const children = (source.children as JsonObject[]).slice()
    const zIndex = (node: JsonObject) => Number((node.style as Css).zIndex) || 0
    children.sort((a, b) => zIndex(a) - zIndex(b))
    const control = isObject(source.control) ? source.control : undefined
    const asControlText = !!control && (control.element === 'input' || control.element === 'textarea' || control.element === 'select')
    const svg = typeof source.svgSource === 'string' ? source.svgSource : undefined
    const image = typeof source.imageSrc === 'string' ? assets.get(source.imageSrc) : undefined
    const paths = svg && source.tag === 'svg' && !children.length && !content && !control && !source.captureRect
      && (!image || (image.contentType === 'image/svg+xml' && image.base64 === Buffer.from(svg).toString('base64')))
      ? convertSvgPaths(svg, widthHeight(rect), id) : undefined
    if (paths && image) vectorizedAssets.add(image.url.slice(image.url.lastIndexOf('/') + 1))
    const painted = paint(paths ? { ...source, imageSrc: undefined } : source, style, rect)
    if (paths) return [{ ...paths, ...position(rect, parent), ...painted }]
    if (content && source.isTextLeaf && !asControlText && !children.length && !Object.keys(painted).length && !control) {
      return [textLayer(content, textRect, parent, style)]
    }
    const layers = children.flatMap(child => layer(child, rect))
    if (content) {
      const left = asControlText ? px(style.paddingLeft) + px(style.borderLeftWidth) : 0
      const right = asControlText ? px(style.paddingRight) + px(style.borderRightWidth) : 0
      const bounds = { ...textRect, x: textRect.x + left, w: textRect.w - left - right }
      layers.unshift(textLayer(content, bounds, rect, style, asControlText))
    }
    if (!layers.length && !Object.keys(painted).length && !control && !source.rasterize) return []
    const props = { id: id(), name: String(source.tag).slice(0, 64), ...position(rect, parent), ...widthHeight(rect), ...painted }
    if (!control && !layers.length && !painted.clip) return [{ ...props, type: 'rectangle' }]
    return [{ ...props, type: 'frame', layout: 'none', children: layers, ...(control && { metadata: { penxControl: control } }) }]
  }

  const source = snapshot.root as JsonObject
  const rect = source.rect as Rect
  const viewport = snapshot.viewport as { w: number; h: number }
  const fill = color(snapshot.pageBackground)
  const rootId = id()
  const root = { id: rootId, type: 'frame', name: capture.title || new URL(capture.url).hostname, x, y,
    layout: 'none', clip: true, width: viewport.w, height: Number(capture.viewportCapture ? viewport.h : snapshot.documentHeight ?? viewport.h),
    ...(fill && { fill }), children: layer(source, rect) }
  const destination = data.version === PAGE_VERSION
    ? (data.children as JsonObject[]).find(node => node.type === 'page') : data
  if (!destination) throw new Error('The board has no page for the imported frame.')
  destination.children = [...(Array.isArray(destination.children) ? destination.children : []), root]
  for (const font of fonts) resource(font.url)
  return { data, rootId, assets: emitted, vectorizedAssets, warnings: [...warnings] }
}
