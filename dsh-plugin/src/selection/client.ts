import type { InputActions, InputState, QuoteSummary } from '../dsh-api'
import { t } from '../client/locale'
import { selectionReferenceQuote, type PenxNode } from './protocol'

const QUOTE_HOST = '[data-composer-quote]'
const QUOTE_SELECTOR = `${QUOTE_HOST} [data-quote-preview][data-removable]`
const ATOMIC_NODE = '[data-lexical-decorator]'

export interface PenxSelection {
  readonly file?: string
  readonly canvasId?: string
  readonly revision?: string
  readonly snapshot?: boolean
  readonly unsavedDraft?: boolean
  readonly nodes?: readonly PenxNode[]
}

interface SelectionUpdate {
  readonly key: string
  readonly quote: { readonly text: string; readonly summary: QuoteSummary } | null
}

type QuoteInputActions = InputActions & Required<Pick<InputActions, 'captureInsertion' | 'insertText'>>

function canInsertOwnLine(actions: InputActions): actions is QuoteInputActions {
  return typeof actions.captureInsertion === 'function' && typeof actions.insertText === 'function'
}

interface QuoteRemoval {
  readonly draft: string
  readonly at: number
}

interface QuoteSeparators extends QuoteRemoval {
  readonly count: number
  readonly revision: number
}

interface ManagedQuote {
  readonly text: string
  readonly summary: QuoteSummary
  readonly preexisting: WeakSet<HTMLElement>
  readonly separators?: QuoteSeparators
  host?: HTMLElement
  removing?: QuoteRemoval
  raw?: boolean
}

interface SelectionChannel {
  current?: SelectionUpdate
  handled?: SelectionUpdate
  managed?: ManagedQuote
  unsupported?: boolean
  readonly removing: WeakSet<HTMLElement>
}

function countSuffix(count: number): string {
  return count > 1 ? t('andNMore', { count }) : ''
}

function singleLine(value: string): string {
  return value.replace(/[\s\u0085]+/gu, ' ').trim().replaceAll('"', '＂').replaceAll('{', '｛').replaceAll('}', '｝')
}

function middleEllipsis(text: string, limit: number): string {
  const characters = [...text]
  if (characters.length <= limit) return text
  const left = Math.ceil((limit - 1) / 2)
  const right = limit - 1 - left
  return `${characters.slice(0, left).join('')}…${characters.slice(characters.length - right).join('')}`
}

function filenameOf(file: string | undefined): string {
  return singleLine(file?.split(/[/\\]/u).pop() ?? '') || t('canvasTitle')
}

function estimatedWidth(text: string): number {
  let width = 0
  for (const char of text) {
    if (/[ ilI.,'|!]/u.test(char)) width += 4
    else if (/[frtj›-]/u.test(char)) width += 6
    else if (char.length > 1 || /\p{Extended_Pictographic}/u.test(char)) width += 21
    else if (/^[a-z\d]$/u.test(char) && !/[mw]/u.test(char)) width += 8
    else if (/^[\x21-\x7e]$/u.test(char) && !/[MWmw@%&]/u.test(char)) width += 10
    else width += 14
  }
  return width
}

function selectionLine(file: string | undefined, nodeName: string, nodeCount: number): string {
  const stem = filenameOf(file).replace(/\.pen$/iu, '').trimEnd() || t('canvasTitle')
  const name = singleLine(nodeName) || t('untitledObject')
  const separator = ' › '
  const suffix = countSuffix(nodeCount)
  const remaining = 34 - separator.length - suffix.length
  let fileLimit = Math.min(14, remaining - 3, [...stem].length)
  let filename = middleEllipsis(stem, fileLimit)
  let nodeLimit = Math.min(16, remaining - fileLimit, [...name].length)
  let node = middleEllipsis(name, nodeLimit)
  // The native composer leaves roughly 247px for quote text at a 360px card width.
  const widthBudget = 240 - estimatedWidth(separator + suffix)
  while (estimatedWidth(filename) + estimatedWidth(node) > widthBudget && (fileLimit > 1 || nodeLimit > 1)) {
    if (nodeLimit > 6 || (fileLimit <= 3 && nodeLimit > 1)) node = middleEllipsis(name, --nodeLimit)
    else filename = middleEllipsis(stem, --fileLimit)
  }
  return `${filename}${separator}${node}${suffix}`
}

function makeUpdate(selection: PenxSelection): SelectionUpdate {
  const { file, canvasId, revision, snapshot, unsavedDraft, nodes = [] } = selection
  const first = nodes[0]
  if (!first || !file || !revision) return { key: '', quote: null }
  const key = JSON.stringify([file, canvasId, snapshot ? revision : null, nodes.map(node => node.id).sort()])
  const label = selectionLine(file, first.name, nodes.length)
  const quote = selectionReferenceQuote(label, file, revision, snapshot ? 'history' : unsavedDraft ? 'draft' : 'saved',
    nodes.map(({ id, name, type }) => ({ id, name, type })))
  return { key, quote }
}

function findComposer(sessionId: string): HTMLElement | undefined {
  const seats = [...document.querySelectorAll<HTMLElement>('[data-conversation-session]')]
    .filter(content => content.getAttribute('data-conversation-session') === sessionId)
    .flatMap(content => [...content.querySelectorAll<HTMLElement>('[data-composer-seat]')])
  return seats.length === 1 ? seats[0] : undefined
}

function findManagedQuote(previews: NodeListOf<HTMLElement>, managed: ManagedQuote) {
  for (const preview of previews) {
    const host = preview.closest<HTMLElement>(QUOTE_HOST)
    // An older JSON quote can have the same visible summary.
    if (!host || (managed.host ? managed.host !== host : managed.preexisting.has(host))) continue
    const body = preview.querySelector('[data-quote-preview-text]')
    const first = body?.firstElementChild
    const raw = first === null && body?.textContent === managed.text
    const { label, title, detail } = managed.summary
    const accessible = first?.nextElementSibling?.textContent
    const summarized = first?.textContent === label
      && (accessible === title || (detail !== undefined && accessible === `${title} ${detail}`))
      && body?.lastElementChild?.textContent === managed.summary.body
    if (!raw && !summarized) continue
    const remove = preview.querySelector('button')
    if (remove) return { host, remove, raw }
  }
}

function detectDraft(editor: HTMLElement, target?: HTMLElement): QuoteRemoval {
  let draft = ''
  let at = -1
  function walk(node: Node): void {
    if (node === target) at = draft.length
    if (node.nodeType === 3) draft += node.textContent ?? ''
    else if (node instanceof Element && node.matches(ATOMIC_NODE)) draft += '\uFFFC'
    else if (node instanceof Element && node.tagName === 'BR' && !node.hasAttribute('data-lexical-managed-linebreak')) draft += '\n'
    else for (const child of node.childNodes) walk(child)
  }
  // The host's insertion span counts decorators as one character and block gaps as one LF.
  for (const [index, block] of [...editor.children].entries()) {
    if (index > 0) draft += '\n'
    walk(block)
  }
  return { draft, at }
}

function insertOwnLine(actions: QuoteInputActions, editor: HTMLElement, draft: string, text: string, summary: QuoteSummary, position?: number) {
  const initial = actions.captureInsertion()
  const restoreCaret = editor.ownerDocument.activeElement !== editor
  const at = position ?? initial.end
  if (at > draft.length) return
  const leading = at > 0 && draft[at - 1] !== '\n' ? '\n' : ''
  const trailing = draft[at] !== '\n' ? '\n' : ''
  if ((leading || at !== initial.end) && !actions.insertText(leading, { ...initial, start: at, end: at })) return
  if (!actions.insertQuote(text, summary)) {
    if (leading) actions.insertText('', { ...actions.captureInsertion(), start: at, end: at + 1 })
    return
  }
  const after = actions.captureInsertion()
  // A trailing LF in a text node leaves Chromium typing before it. Use the native hard break instead.
  if (trailing && restoreCaret) actions.insertText('', { ...after, start: after.end })
  const nativeBreak = trailing !== '' && !editor.dispatchEvent(new InputEvent('beforeinput', {
    inputType: 'insertLineBreak', bubbles: true, cancelable: true,
  }))
  const next = nativeBreak || !trailing ? after.end + 1 : after.end
  // The revision-guarded edit commits the native break and leaves the caret after it.
  const current = actions.captureInsertion()
  const moved = actions.insertText(nativeBreak ? '' : trailing, { ...current, start: next, end: next })
  const count = leading.length + (moved ? trailing.length : 0)
  const separators = count > 0 ? {
    draft: draft.slice(0, at) + '\n'.repeat(count) + draft.slice(at),
    at, count, revision: actions.captureInsertion().draftRev,
  } : undefined
  return { separators }
}

interface PanelFocus {
  readonly iframe: HTMLIFrameElement
  readonly restore: () => void
}

function preserveFocus(panel: PanelFocus, editor: HTMLElement, action: () => void): void {
  const document = editor.ownerDocument
  const wasInPanel = document.activeElement === panel.iframe
  action()
  if (wasInPanel) queueMicrotask(() => {
    if (document.activeElement === editor) panel.restore()
  })
}

export function createSelectionContext() {
  const channels = new WeakMap<InputActions, SelectionChannel>()
  const forInput = (actions: InputActions) => {
    let channel = channels.get(actions)
    if (channel === undefined) {
      channel = { removing: new WeakSet() }
      channels.set(actions, channel)
    }
    return channel
  }

  return {
    supports(actions: InputActions): boolean {
      return typeof actions.insertQuote === 'function' && actions.insertQuote.length >= 2
        && canInsertOwnLine(actions)
        && !channels.get(actions)?.unsupported
    },
    select(actions: InputActions, selection: PenxSelection): void {
      const channel = forInput(actions)
      const next = makeUpdate(selection)
      const current = channel.current
      if (current?.key !== next.key || (current.quote?.text !== next.quote?.text
        && (channel.handled !== current || channel.managed !== undefined))) channel.current = next
    },
    connect(actions: InputActions, sessionId: string, input: InputState, panel: PanelFocus, onUnsupported: () => void): (() => void) | undefined {
      const channel = forInput(actions)
      const update = channel.current
      if (update === undefined || input.phase !== 'plain' || !canInsertOwnLine(actions)
        || (channel.handled === update && !channel.managed)) return

      const sync = () => {
        if (channel.current !== update || channel.unsupported) {
          observer.disconnect()
          return
        }
        const seat = findComposer(sessionId)
        const editor = seat?.querySelector<HTMLElement>('[data-composer-input]')
        if (!seat || !editor) return
        const previews = seat.querySelectorAll<HTMLElement>(QUOTE_SELECTOR)
        const managed = channel.managed
        const quote = managed && findManagedQuote(previews, managed)
        if (managed && quote) {
          managed.host = quote.host
          if ((quote.raw || channel.handled !== update) && !channel.removing.has(quote.host)) {
            const before = detectDraft(editor, quote.host)
            if (before.at >= 0) {
              const end = before.at + (before.draft[before.at + 1] === ' ' ? 2 : 1)
              managed.removing = { at: before.at, draft: before.draft.slice(0, before.at) + before.draft.slice(end) }
            }
            managed.raw = quote.raw
            channel.removing.add(quote.host)
            preserveFocus(panel, editor, () => quote.remove.click())
          }
          return
        }
        // Lexical mounts the host before the React portal containing the preview.
        if (managed?.host && seat.contains(managed.host)) return
        if (managed && !managed.host && input.draft.split(/\r?\n/u).some(line => line.trimEnd() === `> ${managed.text}`)) return
        channel.managed = undefined
        preserveFocus(panel, editor, () => {
          let current = detectDraft(editor).draft
          let at = managed?.removing?.draft === current ? managed.removing.at : undefined
          const separators = managed?.separators
          if (separators && current === separators.draft) {
            const span = actions.captureInsertion()
            // Only the native deletion may have edited the draft since we inserted the separators.
            if (span.draftRev === separators.revision + 1 && actions.insertText('', {
              ...span, start: separators.at, end: separators.at + separators.count,
            })) {
              at = separators.at
              current = detectDraft(editor).draft
            }
          }
          if (managed?.raw) {
            channel.unsupported = true
            observer.disconnect()
            onUnsupported()
          } else if (channel.handled === update || update.quote === null) {
            channel.handled = update
            observer.disconnect()
          } else {
            const { text, summary } = update.quote
            const preexisting = new WeakSet(seat.querySelectorAll<HTMLElement>(QUOTE_HOST))
            const inserted = insertOwnLine(actions, editor, current, text, summary, at)
            if (inserted) {
              channel.handled = update
              const hosts = [...seat.querySelectorAll<HTMLElement>(QUOTE_HOST)].filter(host => !preexisting.has(host))
              channel.managed = { text, summary, preexisting, ...inserted, ...(hosts.length === 1 ? { host: hosts[0] } : {}) }
            }
          }
        })
      }
      const observer = new MutationObserver(sync)
      observer.observe(findComposer(sessionId) ?? document.body, { childList: true, subtree: true })
      sync()
      return () => { observer.disconnect() }
    },
  }
}
