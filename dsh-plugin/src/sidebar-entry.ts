import type {
  ClientContext, DocumentBodyProps, ObservableSnapshot, PenxTitleProps, Slots,
} from './dsh-api'
import { t } from './client/locale'

const React = require('react') as typeof import('react')

export const PENX_KIND = 'penx'
const FILE_PREVIEW = 'dsh-penx:open-file'
const DOCUMENT_SEAT = 'sidebar.right.tab.document'

export type PenxOpenMessage = { readonly type: 'penx:open'; readonly file: string }

export function isPenxFile(path: unknown): path is string {
  return typeof path === 'string' && /^(?:\/|[a-z]:[\\/]|\\\\[^.\\?][^\\]*\\[^\\]+\\)/i.test(path)
    && !path.includes('\0') && /\.pen$/i.test(path)
}

export function createPenxTitles() {
  let snapshot: ReadonlyMap<AbortSignal, string> = new Map()
  const listeners = new Set<() => void>()
  const observed = new WeakSet<AbortSignal>()
  const source: ObservableSnapshot<typeof snapshot> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  function reportTitle(signal: AbortSignal, title: string | null): void {
    if (signal.aborted && title !== null) return
    if (snapshot.get(signal) === (title ?? undefined)) return
    const titles = new Map(snapshot)
    if (title === null) titles.delete(signal)
    else {
      titles.set(signal, title)
      if (!observed.has(signal)) {
        observed.add(signal)
        signal.addEventListener('abort', () => reportTitle(signal, null), { once: true })
      }
    }
    snapshot = titles
    for (const listener of listeners) listener()
  }
  return { source, reportTitle }
}

export function PenxTitle({ useTabInfo, usePenxTitles }: PenxTitleProps): string {
  const signal = useTabInfo?.().tab.signal
  return usePenxTitles?.(titles => signal === undefined ? undefined : titles.get(signal)) ?? t('panelTitle')
}

function OpenPenxFile({ sessionId, resourceAddress, useResource, useTabInfo, openInPenx }: DocumentBodyProps) {
  const { tab } = useTabInfo()
  const { value, failure } = useResource(resourceAddress)
  const file = failure === undefined ? value?.absolutePath : undefined
  React.useEffect(() => {
    if (tab.visible && !tab.signal.aborted && isPenxFile(file)) openInPenx(sessionId, tab, file)
  }, [file, openInPenx, sessionId, tab])
  return React.createElement('p', { role: 'status' }, failure === undefined ? t('openingPenx') : t('unreadableBoard'))
}

export function registerPenxFileEntry(ctx: ClientContext, slots: Slots): void {
  ctx.inject?.(['documentPreviews', 'sidebarRight'], scope => {
    const previews = scope.get('documentPreviews')
    const sidebar = scope.get('sidebarRight')
    if (!previews || !sidebar) return
    const openInPenx: DocumentBodyProps['openInPenx'] = (sessionId, tab, file) => {
      if (sidebar.mounted.getSnapshot() !== sessionId) return false
      const existing = sidebar.openTabs?.getSnapshot().find(entry => entry.sessionId === sessionId && entry.kind === PENX_KIND)
      const options = { params: { file }, revealIfOpened: true } as const
      // Page opens deduplicate within the target pane, so name the existing tab's pane even when it floats.
      if (existing) sidebar.openTab(PENX_KIND, { ...options, replaceTab: existing.tabId })
      else tab.actions.openTab(PENX_KIND, { ...options, replaceTab: true })
      tab.actions.close()
      return true
    }
    scope.effect(() => slots.inject(DOCUMENT_SEAT, () => {
      const disposeBody = slots.register({ name: DOCUMENT_SEAT, key: FILE_PREVIEW, inject: () => ({ openInPenx }) }, OpenPenxFile)
      const disposePreview = previews.register({ id: FILE_PREVIEW, extensions: ['pen'], loading: 'renderer', title: () => t('panelTitle') })
      return () => { disposePreview(); disposeBody() }
    }), 'dsh-penx: file entry')
  })
}
