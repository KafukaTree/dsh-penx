// Compare decimal values so common spellings such as 1.0 and 1e2 stay JS numbers.
function decimalValue(token: string): string {
  const [mantissa = '', exponent = '0'] = token.toLowerCase().split('e')
  const [whole = '', fraction = ''] = mantissa.replace(/^-/, '').split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  if (!digits) return '0'
  const significant = digits.replace(/0+$/, '')
  return `${mantissa.startsWith('-') ? '-' : ''}${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`
}

// Run after JSON.parse has validated the text. A colon after a string denotes an object member.
function hasDuplicateMembers(text: string): boolean {
  const objects: Set<string>[] = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '{') objects.push(new Set())
    else if (char === '}') objects.pop()
    else if (char === '"') {
      const start = ++i
      let escaped = false
      for (; text[i] !== '"'; i++) {
        if (text[i] === '\\') { escaped = true; i++ }
      }
      const end = i
      while (text.charCodeAt(i + 1) <= 32) i++
      if (text[i + 1] !== ':') continue
      const name: string = escaped ? JSON.parse(text.slice(start - 1, end + 1)) : text.slice(start, end)
      const keys = objects.at(-1)!
      if (keys.has(name)) return true
      keys.add(name)
    }
  }
  return false
}

export function parseExactJson(text: string): { data: unknown; hasPreciseNumbers: boolean; hasDuplicateKeys: boolean } {
  // Short decimal literals round-trip unchanged. Avoid a reviver pass over ordinary boards.
  if (!/[\d.]{16}|\d[eE][+-]?\d|-0(?:\D|$)/u.test(text)) {
    return { data: JSON.parse(text), hasPreciseNumbers: false, hasDuplicateKeys: hasDuplicateMembers(text) }
  }
  let hasPreciseNumbers = false
  const data: unknown = JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    const source = context?.source
    if (source === undefined) throw new Error('Preserving .pen numbers requires JSON.parse source support.')
    const canonical = String(value)
    if (source === canonical || (Number.isFinite(value) && !Object.is(value, -0)
      && decimalValue(source) === decimalValue(canonical))) return value
    hasPreciseNumbers = true
    return (JSON as JSON & { rawJSON(token: string): object }).rawJSON(source)
  })
  return { data, hasPreciseNumbers, hasDuplicateKeys: hasDuplicateMembers(text) }
}
