import { parseFragment, type DefaultTreeAdapterTypes as Html } from 'parse5'
import type { JsonObject } from '../design/document'

type Bounds = [minX: number, minY: number, maxX: number, maxY: number]
type Matrix = [number, number, number, number, number, number]
type Viewport = { width: number; height: number }
type Placement = Viewport & { x?: number; y?: number; name?: string }
type Style = typeof defaults

const defaults = {
  color: 'black', fill: 'black', stroke: 'none', 'fill-opacity': '1', 'stroke-opacity': '1', 'fill-rule': 'nonzero',
  'stroke-width': '1', 'stroke-linecap': 'butt', 'stroke-linejoin': 'miter', 'stroke-miterlimit': '4',
  'stroke-dasharray': 'none', 'stroke-dashoffset': '0',
}
const attrsByTag: Record<string, string> = {
  svg: 'viewBox preserveAspectRatio x y width height xmlns', g: '', path: 'd', rect: 'x y width height rx ry',
  circle: 'cx cy r', ellipse: 'cx cy rx ry', line: 'x1 x2 y1 y2', polygon: 'points', polyline: 'points',
}
const namespace = 'http://www.w3.org/2000/svg'
const identity: Matrix = [1, 0, 0, 1, 0, 0]
const magnitude = 1_000_000
const numeric = '[+-]?(?:\\d*\\.\\d+|\\d+\\.?)(?:e[+-]?\\d+)?'
const numberPattern = new RegExp(`^${numeric}$`, 'iu')
const lengthPattern = new RegExp(`^${numeric}(?:px)?$`, 'iu')
const pathToken = new RegExp(`${numeric}|[a-z]|[\\s,]+`, 'giyu')

class UnsupportedSvg extends Error {}
function requireSvg(condition: unknown): asserts condition {
  if (!condition) throw new UnsupportedSvg()
}

function length(value: string | undefined, fallback = 0) {
  if (value === undefined) return fallback
  requireSvg(lengthPattern.test(value))
  const result = parseFloat(value)
  requireSvg(Math.abs(result) <= magnitude)
  return result
}

function list(value: string): number[] {
  const items = value.trim().split(/\s*,\s*|\s+/u)
  requireSvg(items.every(item => numberPattern.test(item)))
  return items.map(item => length(item))
}

function unit(value: string) {
  const fraction = value.endsWith('%') ? length(value.slice(0, -1)) / 100 : length(value)
  return Math.max(0, Math.min(fraction, 1))
}

function viewportLength(value: string | undefined, reference: number, fallback = 0) {
  return value?.endsWith('%') ? length(value.slice(0, -1)) * reference / 100 : length(value, fallback)
}

function paint(value: string, color: string, opacity: string): string | undefined {
  const resolved = (value.toLowerCase() === 'currentcolor' ? color : value).toLowerCase()
  const named: Record<string, string> = { black: '#000000', white: '#ffffff', red: '#ff0000', blue: '#0000ff', green: '#008000', transparent: '#00000000' }
  if (resolved === 'none') return
  let result = named[resolved] ?? resolved
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)[, ]+\s*(\d+(?:\.\d+)?)[, ]+\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*\.?\d+%?))?\s*\)$/u.exec(result)
  if (rgb) result = '#' + rgb.slice(1, 4).map(channel => byte(Number(channel))).join('') + (rgb[4] === undefined ? '' : byte(255 * unit(rgb[4])))
  requireSvg(/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/u.test(result))
  const expanded = result.length <= 5 ? '#' + [...result.slice(1)].map(char => char.repeat(2)).join('') : result
  const alpha = Math.round((expanded.length === 9 ? parseInt(expanded.slice(7), 16) : 255) * unit(opacity))
  return alpha ? expanded.slice(0, 7) + (alpha === 255 ? '' : byte(alpha)) : undefined
}

function byte(value: number) {
  return Math.round(Math.min(255, value)).toString(16).padStart(2, '0')
}

function multiply([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: Matrix): Matrix {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f]
}

function transform(value = ''): Matrix {
  const term = /\s*,?\s*(matrix|translate|scale|rotate)\(([^()]*)\)\s*/gyu
  let result = identity
  while (term.lastIndex < value.length) {
    const part = term.exec(value)
    requireSvg(part)
    const args = list(part[2]!)
    const [x = 0, y = 0, z = 0] = args
    let next: Matrix
    switch (part[1]) {
      case 'matrix':
        requireSvg(args.length === 6)
        next = args as Matrix
        break
      case 'translate':
        requireSvg(args.length === 1 || args.length === 2)
        next = [1, 0, 0, 1, x, y]
        break
      case 'scale':
        requireSvg(args.length === 1 || args.length === 2)
        next = [x, 0, 0, args.length === 1 ? x : y, 0, 0]
        break
      default: {
        requireSvg(args.length === 1 || args.length === 3)
        const radians = x * Math.PI / 180
        const cos = Math.cos(radians), sin = Math.sin(radians)
        next = [cos, sin, -sin, cos, y - cos * y + sin * z, z - sin * y - cos * z]
      }
    }
    result = multiply(result, next)
  }
  requireSvg(result.every(item => Math.abs(item) <= magnitude))
  return result
}

function viewBoxTransform(box: Bounds | undefined, aspect: string, width: number, height: number): Matrix {
  if (!box) return identity
  const [x, y, w, h] = box
  requireSvg(w > 0 && h > 0)
  const sx = width / w, sy = height / h
  if (aspect === 'none') return [sx, 0, 0, sy, -x * sx, -y * sy]
  const alignment = /^x(Min|Mid|Max)Y(Min|Mid|Max)(?:\s+(meet|slice))?$/u.exec(aspect)
  requireSvg(alignment)
  const scale = alignment[3] === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy)
  const ratio = (position: string) => ['Min', 'Mid', 'Max'].indexOf(position) / 2
  return [scale, 0, 0, scale, (width - w * scale) * ratio(alignment[1]!) - x * scale,
    (height - h * scale) * ratio(alignment[2]!) - y * scale]
}

// Use the actual SVG bounds for simple lines. Curve control points and full
// arc ellipses give conservative bounds so neither renderer clips the geometry.
function pathBounds(geometry: string): Bounds {
  const sizes: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 }
  const bounds: Bounds = [Infinity, Infinity, -Infinity, -Infinity]
  let x = 0, y = 0, startX = 0, startY = 0, controlX = 0, controlY = 0
  let command = '', previous = '', pending = false, drew = false
  let lastWasNumber = false, waitingAfterComma = false
  const coordinates: number[] = []
  function track(px: number, py: number) {
    requireSvg(Math.abs(px) <= magnitude && Math.abs(py) <= magnitude)
    bounds[0] = Math.min(bounds[0], px)
    bounds[1] = Math.min(bounds[1], py)
    bounds[2] = Math.max(bounds[2], px)
    bounds[3] = Math.max(bounds[3], py)
  }
  pathToken.lastIndex = 0
  while (pathToken.lastIndex < geometry.length) {
    const token = pathToken.exec(geometry)?.[0]
    requireSvg(token)
    if (/^[\s,]+$/u.test(token)) {
      if (token.includes(',')) {
        requireSvg(lastWasNumber && !waitingAfterComma && token.indexOf(',') === token.lastIndexOf(','))
        waitingAfterComma = true
      }
      continue
    }
    if (/^[a-z]$/iu.test(token)) {
      requireSvg(!coordinates.length && !pending && !waitingAfterComma)
      lastWasNumber = false
      requireSvg(previous || /^m$/iu.test(token))
      command = token
      const upper = command.toUpperCase()
      requireSvg(Object.hasOwn(sizes, upper))
      if (upper === 'Z') {
        x = startX; y = startY
        previous = upper
        command = ''
      } else pending = true
      continue
    }
    requireSvg(command)
    lastWasNumber = true
    waitingAfterComma = false
    coordinates.push(length(token))
    const upper = command.toUpperCase()
    if (coordinates.length < sizes[upper]!) continue
    const relative = command !== upper
    const px = (index: number) => coordinates[index]! + (relative ? x : 0)
    const py = (index: number) => coordinates[index]! + (relative ? y : 0)
    const last = coordinates.length - 2
    const nx = upper === 'V' ? x : px(Math.max(0, last))
    const ny = upper === 'H' ? y : py(last + 1)
    if (upper === 'M') {
      startX = nx; startY = ny
      command = relative ? 'l' : 'L'
    } else {
      drew = true
      track(x, y)
      track(nx, ny)
      if (upper === 'A') {
        const [rx, ry, angle, large, sweep] = coordinates
        requireSvg(rx! >= 0 && ry! >= 0 && [0, 1].includes(large!) && [0, 1].includes(sweep!))
        if (rx && ry && (x !== nx || y !== ny)) arcBounds(track, x, y, nx, ny, rx, ry, angle!, large === sweep)
      } else if (upper === 'C' || upper === 'S' || upper === 'Q' || upper === 'T') {
        const reflect = upper === 'T' ? ['Q', 'T'].includes(previous) : upper === 'S' && ['C', 'S'].includes(previous)
        if (reflect) track(2 * x - controlX, 2 * y - controlY)
        const index = upper === 'C' ? 2 : 0
        if (upper === 'C') track(px(0), py(1))
        controlX = upper === 'T' ? (reflect ? 2 * x - controlX : x) : px(index)
        controlY = upper === 'T' ? (reflect ? 2 * y - controlY : y) : py(index + 1)
        track(controlX, controlY)
      }
    }
    x = nx; y = ny
    previous = upper
    pending = false
    coordinates.length = 0
  }
  requireSvg(drew && !coordinates.length && !pending && !waitingAfterComma)
  return bounds
}

function arcBounds(track: (x: number, y: number) => void, x: number, y: number, nx: number, ny: number,
  rx: number, ry: number, angle: number, sameFlags: boolean) {
  const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180)
  const dx = (x - nx) / 2, dy = (y - ny) / 2
  const cx0 = (cos * dx + sin * dy) / rx, cy0 = (-sin * dx + cos * dy) / ry
  const size = cx0 ** 2 + cy0 ** 2
  const radiusScale = Math.max(1, Math.sqrt(size))
  const centerScale = Math.sqrt(Math.max(0, 1 / size - 1)) * (sameFlags ? -1 : 1)
  const ox = centerScale * cy0 * rx, oy = -centerScale * cx0 * ry
  const cx = cos * ox - sin * oy + (x + nx) / 2, cy = sin * ox + cos * oy + (y + ny) / 2
  const w = Math.hypot(rx * cos, ry * sin) * radiusScale, h = Math.hypot(rx * sin, ry * cos) * radiusScale
  track(cx - w, cy - h)
  track(cx + w, cy + h)
}

function shape(tag: string, attrs: Record<string, string>): string {
  const get = (key: string) => length(attrs[key])
  if (tag === 'path') return attrs.d ?? ''
  if (tag === 'line') return `M${get('x1')} ${get('y1')}L${get('x2')} ${get('y2')}`
  if (tag === 'polyline' || tag === 'polygon') {
    const points = list(attrs.points ?? '')
    requireSvg(points.length >= 4 && points.length % 2 === 0)
    return `M${points.join(' ')}${tag === 'polygon' ? 'Z' : ''}`
  }
  if (tag === 'rect') {
    const x = get('x'), y = get('y'), w = get('width'), h = get('height')
    requireSvg(w > 0 && h > 0)
    const rx = Math.min(w / 2, length(attrs.rx ?? attrs.ry)), ry = Math.min(h / 2, length(attrs.ry ?? attrs.rx))
    requireSvg(rx >= 0 && ry >= 0)
    if (!rx || !ry) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`
    const arc = `A${rx} ${ry} 0 0 1`
    return `M${x + rx} ${y}H${x + w - rx}${arc} ${x + w} ${y + ry}V${y + h - ry}${arc} ${x + w - rx} ${y + h}H${x + rx}${arc} ${x} ${y + h - ry}V${y + ry}${arc} ${x + rx} ${y}Z`
  }
  const x = get('cx'), y = get('cy'), rx = get(tag === 'circle' ? 'r' : 'rx'), ry = get(tag === 'circle' ? 'r' : 'ry')
  requireSvg(rx > 0 && ry > 0)
  return `M${x - rx} ${y}A${rx} ${ry} 0 1 0 ${x + rx} ${y}A${rx} ${ry} 0 1 0 ${x - rx} ${y}Z`
}

function pathLayer(tag: string, attrs: Record<string, string>, style: Style, [a, b, c, d, e, f]: Matrix): JsonObject | undefined {
  const fill = tag === 'line' ? undefined : paint(style.fill, style.color, style['fill-opacity'])
  const stroke = paint(style.stroke, style.color, style['stroke-opacity'])
  const weight = stroke ? length(style['stroke-width']) : 0
  if (!fill && !weight) return
  requireSvg(weight >= 0 && ['nonzero', 'evenodd'].includes(style['fill-rule']))
  const sx = Math.hypot(a, b), sy = Math.hypot(c, d)
  const tolerance = 1e-9
  // Pen scales the path geometry before adding its stroke. A nonuniform
  // SVG stroke or an affine shear cannot be represented with these properties.
  requireSvg(sx > tolerance && sy > tolerance && a * d - b * c > 0 && Math.abs((a * c + b * d) / (sx * sy)) < tolerance)
  const cap = style['stroke-linecap'], join = style['stroke-linejoin']
  if (weight) {
    requireSvg(Math.abs(sx / sy - 1) < tolerance && ['butt', 'round', 'square'].includes(cap) && ['miter', 'round', 'bevel'].includes(join))
    requireSvg(style['stroke-dasharray'] === 'none' && length(style['stroke-miterlimit']) === 4)
  }
  const geometry = shape(tag, attrs)
  const [minX, minY, maxX, maxY] = pathBounds(geometry)
  // Leave room for the centered stroke in SVG previews, including miter tips.
  const pad = weight * (join === 'miter' ? 2 : cap === 'square' ? Math.SQRT1_2 : 0.5)
  const left = minX - pad, top = minY - pad
  const w = Math.max(1e-5, maxX - minX + 2 * pad), h = Math.max(1e-5, maxY - minY + 2 * pad)
  const x = a * left + c * top + e, y = b * left + d * top + f
  const width = w * sx, height = h * sy
  requireSvg([x, y, width, height].every(item => Math.abs(item) <= magnitude))
  const angle = Math.atan2(b, a) * 180 / Math.PI
  return { type: 'path', name: attrs.id || tag, geometry, x, y, width, height, viewBox: [left, top, w, h],
    fillRule: style['fill-rule'], ...(fill && { fill }), ...(Math.abs(angle) > tolerance && { rotation: -angle }),
    ...(weight && { stroke, strokeWidth: weight * sx, strokeAlignment: 'center', strokeLinecap: cap, strokeLinejoin: join }) }
}

// Convert a static SVG image as an atomic unit. The caller can keep the source
// image when any graphics feature requires the SVG renderer.
export function convertSvgPaths(markup: string, placement: Placement, createId: () => string): JsonObject | undefined {
  const { width, height } = placement
  if (!markup || markup.length > 512 * 1024 || !(width > 0 && height > 0 && width <= magnitude && height <= magnitude)) return
  try {
    const parsed = parseFragment(markup, { onParseError: () => { throw new UnsupportedSvg() } })
    const elements = (nodes: Html.ChildNode[]) => nodes.filter(node => node.nodeName !== '#text' || Boolean((node as Html.TextNode).value.trim()))
    const roots = elements(parsed.childNodes)
    const root = roots[0] as Html.Element | undefined
    requireSvg(roots.length === 1 && root?.tagName === 'svg')
    let paths = 0
    let count = 0
    function visit(el: Html.ChildNode, viewport: Viewport, matrix: Matrix, inherited: Style, depth = 0): JsonObject[] {
      requireSvg(++count <= 2048 && depth <= 64 && 'tagName' in el && el.namespaceURI === namespace && Object.hasOwn(attrsByTag, el.tagName))
      const allowed = attrsByTag[el.tagName]!.split(' ')
      const attrs: Record<string, string> = Object.create(null)
      for (const { name, prefix, value } of el.attrs) {
        requireSvg((!prefix || name === 'xmlns') && (allowed.includes(name) || Object.hasOwn(defaults, name)
          || ['opacity', 'id', 'transform', 'vector-effect', 'clip-path'].includes(name)))
        attrs[name] = value.trim()
      }
      requireSvg((attrs['vector-effect'] === undefined || attrs['vector-effect'] === 'none') && (attrs['clip-path'] === undefined || attrs['clip-path'] === 'none'))
      const style = { ...inherited }
      for (const key of Object.keys(defaults) as (keyof Style)[]) {
        const value = attrs[key]
        if (value !== undefined && value !== 'inherit') style[key] = value
      }
      if (style.color.toLowerCase() === 'currentcolor') style.color = inherited.color
      const opacity = unit(attrs.opacity ?? '1')
      const next = multiply(matrix, transform(attrs.transform))
      const frame = (children: JsonObject[], props: JsonObject = {}) => ({ type: 'frame', name: attrs.id || el.tagName,
        layout: 'none', x: 0, y: 0, ...viewport, ...(opacity < 1 && { opacity }), ...props, children })
      const children = elements(el.childNodes)
      if (el.tagName === 'svg') {
        const [a, b, c, d, e, f] = next
        requireSvg(a > 0 && d > 0 && b === 0 && c === 0)
        if (!depth) requireSvg(a === 1 && d === 1 && e === 0 && f === 0)
        // The outer capture box is already in page coordinates. A nested SVG
        // has a separate viewport, whose local dimensions default to 100%.
        const w = depth ? viewportLength(attrs.width, viewport.width, viewport.width) : width
        const h = depth ? viewportLength(attrs.height, viewport.height, viewport.height) : height
        const x = depth ? viewportLength(attrs.x, viewport.width) : 0, y = depth ? viewportLength(attrs.y, viewport.height) : 0
        const bounds = { x: a * x + e, y: d * y + f, width: a * w, height: d * h }
        requireSvg(w > 0 && h > 0 && Object.values(bounds).every(item => Math.abs(item) <= magnitude))
        const box = attrs.viewBox === undefined ? undefined : list(attrs.viewBox)
        requireSvg(box === undefined || box.length === 4)
        const scaled = multiply([a, 0, 0, d, 0, 0], viewBoxTransform(box as Bounds | undefined, attrs.preserveAspectRatio ?? 'xMidYMid meet', w, h))
        const view = box ? { width: box[2]!, height: box[3]! } : { width: w, height: h }
        const nodes = children.flatMap(child => visit(child, view, scaled, style, depth + 1))
        return [frame(nodes, { ...bounds, clip: true })]
      }
      if (el.tagName === 'g') {
        const nodes = children.flatMap(child => visit(child, viewport, next, style, depth + 1))
        return opacity === 1 ? nodes : [frame(nodes)]
      }
      requireSvg(!children.length)
      const node = pathLayer(el.tagName, attrs, style, next)
      if (!node) return []
      ++paths
      return opacity === 1 ? [node] : [frame([node])]
    }
    const [converted] = visit(root, { width, height }, identity, defaults)
    requireSvg(converted && paths)
    const assignIds = (node: JsonObject): JsonObject => ({ ...node, id: createId(),
      ...(Array.isArray(node.children) && { children: node.children.map(assignIds) }) })
    return assignIds({ ...converted, x: placement.x ?? 0, y: placement.y ?? 0, name: placement.name ?? converted.name })
  } catch (error) {
    if (!(error instanceof UnsupportedSvg)) throw error
  }
}
