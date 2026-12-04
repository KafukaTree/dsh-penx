import { number, object } from './geometry'

const genericFonts = new Map([
  ['serif', 'serif'], ['sans-serif', 'sans-serif'], ['monospace', 'monospace'], ['cursive', 'cursive'],
  ['fantasy', 'fantasy'], ['system-ui', 'system-ui, sans-serif'], ['ui-serif', 'ui-serif, serif'],
  ['ui-sans-serif', 'ui-sans-serif, sans-serif'], ['ui-monospace', 'ui-monospace, monospace'],
  ['ui-rounded', 'ui-rounded, system-ui, sans-serif'], ['emoji', 'emoji, sans-serif'],
  ['math', 'math, serif'], ['fangsong', 'fangsong, serif'],
])

export function genericFontStack(family: unknown): string | undefined {
  if (typeof family === 'string') return genericFonts.get(family.trim().toLowerCase())
}

export function namedFontFamily(family: string): string {
  return `'${family.replace(/['\\\p{Cc}\u2028\u2029]/gu, char => `\\${char.codePointAt(0)!.toString(16)} `)}'`
}

const shadowColor = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([a-z+\-\d.,%\s/]+\))$/iu

export function shadowCss(value: unknown, innerOnly = false): string | undefined {
  const effect = object(value)
  if (effect.type !== 'shadow' || effect.enabled === false || (innerOnly && effect.shadowType !== 'inner')) return undefined
  const color = effect.color === undefined ? '#00000040' : typeof effect.color === 'string' ? effect.color.trim() : ''
  if (!shadowColor.test(color)) return undefined
  const offset = object(effect.offset)
  const x = number(offset.x), y = number(offset.y), blur = number(effect.blur, 8), spread = number(effect.spread)
  if (![x, y, blur, spread].every(Number.isFinite) || blur < 0) return undefined
  const prefix = effect.shadowType === 'inner' ? 'inset ' : ''
  return `${prefix}${x}px ${y}px ${blur}px${spread === 0 ? '' : ` ${spread}px`} ${color}`
}
