import { isObject, newId, pythonRepr, pythonTruthy, type JsonObject } from './document'

export const TEXT_WEIGHTS = ['100', '200', '300', '400', '500', '600', '700', '800', '900'] as const

function base(type: string, name: unknown, props: JsonObject): JsonObject {
  return name == null ? { type, ...props } : { type, name, ...props }
}

function defined(props: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(props).filter(([, value]) => value != null))
}

export function frame(name?: string | null, options: JsonObject = {}): JsonObject {
  const {
    layout = 'none', children, width, height, fill, stroke, strokeWidth, cornerRadius, padding,
    gap, justifyContent, alignItems, clip, x, y, reusable, role, ...extra
  } = options
  return base('frame', name, {
    layout, children: pythonTruthy(children) ? children : [],
    ...defined({ width, height, fill, stroke, strokeWidth, cornerRadius, padding, gap, justifyContent, alignItems, clip, x, y, reusable }),
    ...(role == null ? {} : { metadata: { type: 'role', role } }),
    ...extra,
  })
}

export function text(name?: string | null, content: unknown = '', options: JsonObject = {}): JsonObject {
  const {
    fontSize = 16, textGrowth = 'auto', color = '#111111', fontFamily, fontWeight, textAlign,
    lineHeight, letterSpacing, width, height, x, y, ...extra
  } = options
  const weight = fontWeight == null ? undefined : typeof fontWeight === 'string' ? fontWeight : pythonRepr(fontWeight)
  return base('text', name, {
    content, fontSize, textGrowth, fill: color,
    ...defined({ fontFamily, fontWeight: weight, textAlign, lineHeight, letterSpacing, width, height, x, y }),
    ...extra,
  })
}

export function rectangle(name?: string | null, options: JsonObject = {}): JsonObject {
  const { width = 100, height = 100, fill = '#CCCCCC', cornerRadius, stroke, strokeWidth, x, y, reusable, ...extra } = options
  return base('rectangle', name, { width, height, fill, ...defined({ cornerRadius, stroke, strokeWidth, x, y, reusable }), ...extra })
}

export function ellipse(name?: string | null, options: JsonObject = {}): JsonObject {
  const { width = 100, height = 100, fill = '#CCCCCC', x, y, innerRadius, startAngle, sweepAngle, ...extra } = options
  return base('ellipse', name, { width, height, fill, ...defined({ x, y, innerRadius, startAngle, sweepAngle }), ...extra })
}

export function polygon(name?: string | null, options: JsonObject = {}): JsonObject {
  const { width = 100, height = 100, polygonCount = 3, fill = '#CCCCCC', cornerRadius, x, y, ...extra } = options
  return base('polygon', name, { width, height, polygonCount, fill, ...defined({ cornerRadius, x, y }), ...extra })
}

export function path(name?: string | null, options: JsonObject = {}): JsonObject {
  const { geometry = '', width, height, fill, stroke, strokeWidth, fillRule, x, y, ...extra } = options
  return base('path', name, { geometry, ...defined({ width, height, fill, stroke, strokeWidth, fillRule, x, y }), ...extra })
}

export function icon(name?: string | null, options: JsonObject = {}): JsonObject {
  const { iconName = 'star', library = 'lucide', width = 24, height = 24, fill = '#111111', x, y, ...extra } = options
  return base('icon', name, { icon: iconName, library, width, height, fill, ...defined({ x, y }), ...extra })
}

export function ref(name?: string | null, options: JsonObject = {}): JsonObject {
  const { refId = null, variant, descendants, x, y, ...extra } = options
  return base('ref', name, { ref: refId, ...defined({ variant, descendants, x, y }), ...extra })
}

export function group(name?: string | null, options: JsonObject = {}): JsonObject {
  const { children, x, y, ...extra } = options
  return base('group', name, { children: pythonTruthy(children) ? children : [], ...defined({ x, y }), ...extra })
}

export function note(name?: string | null, content: unknown = '', options: JsonObject = {}): JsonObject {
  const { color = '#FEE484', width = 200, height = 120, x, y } = options
  return base('note', name, { content, color, width, height, ...defined({ x, y }) })
}

function gradientStops(colors: readonly unknown[]): JsonObject[] {
  if (!colors.length) throw new RangeError('tuple index out of range')
  return colors.map((color, index) => ({ color, position: index / Math.max(colors.length - 1, 1) }))
}

export function linearGradient(colors: readonly unknown[], angle = 180): JsonObject {
  return { type: 'gradient', gradientType: 'linear', rotation: angle, colors: gradientStops(colors) }
}

export function radialGradient(colors: readonly unknown[], cx = 0.5, cy = 0.5): JsonObject {
  return {
    type: 'gradient', gradientType: 'radial', center: { x: cx, y: cy },
    size: { width: 1, height: 1 }, colors: gradientStops(colors),
  }
}

export function shadow(color = 'rgba(0,0,0,0.15)', x = 0, y = 4, blur = 12): JsonObject {
  return { type: 'shadow', shadowType: 'outer', offset: { x, y }, blur, color }
}

export function colorVariable(name: string): string {
  return `$${name}`
}

export function withIds(node: JsonObject, idPool = new Set<string>()): JsonObject {
  const copy = structuredClone(node)
  function visit(value: unknown): void {
    if (!isObject(value)) return
    if (!pythonTruthy(value.id)) value.id = newId(idPool)
    if (typeof value.id === 'string') idPool.add(value.id)
    if (Array.isArray(value.children)) for (const child of value.children) visit(child)
  }
  visit(copy)
  return copy
}
