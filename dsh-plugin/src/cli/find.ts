import { isObject, nodePaths, plainTextContent, type JsonObject } from '../mcp-document'
import { RenderDocument } from '../render/html/source'

// Layer names use shell-style matching. A slash is an ordinary name character.
function escapePattern(char: string): string {
  return char.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')
}

function characterClass(pattern: string[], start: number): [string, number] | undefined {
  const negated = pattern[start] === '!'
  const first = start + Number(negated)
  const end = pattern.indexOf(']', first + Number(pattern[first] === ']'))
  if (end < 0) return undefined
  let members = ''
  const escapeMember = (char: string) => char.replace(/[\\\[\]\^-]/gu, '\\$&')
  for (let index = first; index < end; index += 1) {
    const char = pattern[index]!
    if (pattern[index + 1] === '-' && index + 2 < end) {
      const last = pattern[index + 2]!
      if (char.codePointAt(0)! <= last.codePointAt(0)!) members += `${escapeMember(char)}-${escapeMember(last)}`
      index += 2
    } else {
      members += escapeMember(char)
    }
  }
  return [`[${negated ? '^' : ''}${members}]`, end]
}

export function matchName(pattern: string, exact: boolean): (name: string) => boolean {
  if (exact) return name => name === pattern
  const parts = [...pattern]
  let source = '^'
  for (let index = 0; index < parts.length; index += 1) {
    const char = parts[index]!
    if (char === '*') {
      if (parts[index - 1] !== '*') source += '.*'
    } else if (char === '?') {
      source += '.'
    } else {
      const group = char === '[' ? characterClass(parts, index + 1) : undefined
      if (group) {
        const [members, end] = group
        source += members
        index = end
      } else {
        source += escapePattern(char)
      }
    }
  }
  const matcher = new RegExp(source + '(?![\\s\\S])', 'su')
  return name => matcher.test(name)
}

export type NodeSearch = {
  name?: string | null
  text?: string | null
  type?: string | null
  exact?: boolean
  within?: string | null
}

function textExcerpt(content: string, index: number): string {
  const start = Math.max(0, index - 32)
  const end = Math.min(content.length, start + 160)
  const excerpt = content.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '')
  return (start ? '…' : '') + excerpt + (end < content.length ? '…' : '')
}

export function* matchingNodes(data: JsonObject, { name, text, type, exact = false, within }: NodeSearch) {
  if (!name && !text && !type && !within) return
  const matchesName = name ? matchName(name, exact) : undefined
  const variables = text && isObject(data.variables) ? new RenderDocument(data) : undefined
  for (const path of nodePaths(data)) {
    const node = path.at(-1)!
    if (type && node.type !== type) continue
    if (matchesName && !matchesName(typeof node.name === 'string' ? node.name : '')) continue
    if (within && !path.some(ancestor => ancestor.id === within)) continue
    let textPreview: string | undefined
    if (text) {
      if (node.type !== 'text' && node.type !== 'note') continue
      let value = node.content
      if (variables && (Array.isArray(value) || typeof value === 'string' && value.startsWith('$'))) {
        const theme = Object.fromEntries(path.flatMap(layer => isObject(layer.theme) ? Object.entries(layer.theme) : []))
        value = variables.withTheme(theme, () => variables.resolve(node.content))
      }
      const content = plainTextContent(value)
      const index = content.indexOf(text)
      if (index < 0 || exact && content !== text) continue
      textPreview = textExcerpt(content, index)
    }
    yield { node, path, textPreview }
  }
}
