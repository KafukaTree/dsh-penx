import type { QuoteSummary, UserTextRule } from '../dsh-api'

const prefix = 'PenX selection '

type SelectionMode = 'saved' | 'history' | 'draft'

export interface PenxNode {
  readonly id: string
  readonly name: string
  readonly type: string
}

interface SelectionReference {
  readonly v: 1
  readonly label: string
  readonly file_path: string
  readonly revision: string
  readonly mode: SelectionMode
  readonly nodes: readonly PenxNode[]
}

export function selectionReferenceQuote(label: string, file: string, revision: string, mode: SelectionMode, nodes: readonly PenxNode[]): {
  readonly text: string
  readonly summary: QuoteSummary
} {
  const reference: SelectionReference = { v: 1, label, file_path: file, revision, mode, nodes }
  const text = prefix + JSON.stringify(reference).replace(/[\u0085\u2028\u2029]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return { text, summary: { label, title: label, detail: JSON.stringify(reference, null, 2), body: '' } }
}

export interface SelectionQuoteData {
  readonly label: string
  readonly json: string
}

export const selectionReferenceRule: UserTextRule<SelectionQuoteData> = {
  id: 'penx-selection',
  order: -20,
  match(text, from) {
    const lines = /^ {0,3}>[ \t]?PenX selection (\{[^\r\n]*\})[ \t]*$/gmu
    lines.lastIndex = from
    for (let line = lines.exec(text); line !== null; line = lines.exec(text)) {
      const payload = line[1]
      if (payload === undefined) continue
      try {
        const reference = JSON.parse(payload) as Partial<SelectionReference> | null
        if (reference?.v === 1 && typeof reference.label === 'string' && reference.label.length > 0
          && typeof reference.file_path === 'string' && typeof reference.revision === 'string'
          && Array.isArray(reference.nodes) && reference.nodes.length > 0) {
          return {
            id: 'penx-selection', start: line.index, end: lines.lastIndex,
            data: { label: reference.label, json: JSON.stringify(reference, null, 2) },
          }
        }
      } catch {
        // Unrecognized user prose must remain a normal quote.
      }
    }
    return undefined
  },
}
