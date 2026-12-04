/**
 * The PenX panel: an iframe of the bridge-served home that speaks a small
 * message protocol with the DSH client for selection, style, and MCP status.
 */
import type { InputActions, TabBodyProps } from '../dsh-api'
import type { PenxMcpStatus } from '../dsh-host-api'
import type { PenxSelection } from '../selection/client'
import { attachPenxStyle, type StyleInput } from '../style-context'
import { isPenxFile, type PenxOpenMessage } from '../sidebar-entry'
import { t } from './locale'
import {
  PEN_EMBED, action, border, muted, openPanelHome, originOf, sameSelection, surface, tint,
  type HomeState, type PenxWorkspaceTitlebarMessage,
} from './shared'

const React = require('react') as typeof import('react')
const h = React.createElement
const { useCallback, useEffect, useRef, useState } = React

export interface PenxPanelProps extends TabBodyProps {
  readonly workspaceSignal?: AbortSignal
  readonly workspaceVisible?: boolean
  readonly workspaceTitlebarLeading?: number
  readonly styleInputFor?: (sessionId: string) => StyleInput | undefined
}

export function Panel(props: PenxPanelProps): React.ReactElement {
  const [home, setHome] = useState<HomeState>({})
  const [attempt, setAttempt] = useState(0)
  const [loadedUrl, setLoadedUrl] = useState('')
  const [warmUrl, setWarmUrl] = useState('')
  const { url = '', error } = home
  const [selection, setSelection] = useState<PenxSelection | null>(null)
  const [unsupportedActions, setUnsupportedActions] = useState<InputActions>()
  const frame = useRef<HTMLIFrameElement | null>(null)
  const sentOpen = useRef<{ url: string; revision: number } | null>(null)
  const { inputActions, sessionId, selectionContext, useInput, useTabInfo, reportTitle,
    workspaceSignal, workspaceVisible, styleInputFor } = props
  const nativeTab = useTabInfo?.().tab
  const navigation = nativeTab?.navigation
  const signal = nativeTab?.signal ?? workspaceSignal
  const visible = nativeTab?.visible ?? workspaceVisible ?? true
  const input = useInput?.(state => state)
  const autoContext = visible && inputActions !== undefined && sessionId !== undefined && useInput !== undefined
    && unsupportedActions !== inputActions && selectionContext?.supports(inputActions) ? selectionContext : undefined

  useEffect(() => {
    let active = true
    async function openHome(): Promise<void> {
      try {
        const url = await openPanelHome(signal)
        if (active && !signal?.aborted) setHome({ url })
      } catch (reason) {
        if (active) setHome({ error: reason instanceof Error ? reason.message : String(reason) })
      }
    }
    openHome()
    return () => { active = false }
  }, [attempt, signal])

  // The home page is served by the bridge, a different origin from the DSH app:
  // it announces its selection as plain messages, and only this panel's frame may speak for it.
  useEffect(() => {
    if (url === '') return undefined
    const origin = originOf(url)
    if (origin === '') return undefined
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin) return
      const source = frame.current?.contentWindow
      if (!source || event.source !== source) return
      const data = event.data as PenxSelection & { type?: unknown } | null
      if (data === null || typeof data !== 'object') return
      if (data.type === 'penx:style-context' && 'requestId' in data && typeof data.requestId === 'number' && Number.isSafeInteger(data.requestId)) {
        const input = inputActions ?? (sessionId === undefined ? undefined : styleInputFor?.(sessionId))
        const error = visible && !signal?.aborted
          ? attachPenxStyle(input, 'style' in data ? data.style : undefined)
          : t('styleNeedsVisible')
        source.postMessage({ type: 'penx:style-context-result', requestId: data.requestId, ok: error === undefined, error }, origin)
        return
      }
      if (data.type === 'penx:mcp-status-request' && 'requestId' in data && typeof data.requestId === 'number') {
        const { requestId } = data
        void (async () => {
          let status: PenxMcpStatus = { state: 'managed' }
          try {
            const response = await fetch('/dsh-penx/mcp-status', { headers: { 'x-dsh-penx': '1' } })
            if (response.ok) status = await response.json() as PenxMcpStatus
          } catch {}
          if (frame.current?.contentWindow === source) {
            source.postMessage({ type: 'penx:mcp-status', requestId, status }, origin)
          }
        })()
        return
      }
      if (data.type === 'penx:title') {
        const title = 'title' in data ? data.title : undefined
        if (signal && (title === null || (typeof title === 'string' && title !== ''))) reportTitle?.(signal, title)
        return
      }
      if (data.type !== 'penx:selection') return
      if (data.nodes !== undefined && (!Array.isArray(data.nodes) || !data.nodes.every(node =>
        node && typeof node.id === 'string' && typeof node.name === 'string' && typeof node.type === 'string'))) return
      if ([data.file, data.canvasId, data.revision].some(value => value !== undefined && typeof value !== 'string')) return
      if ([data.snapshot, data.unsavedDraft].some(value => value !== undefined && typeof value !== 'boolean')) return
      setSelection((previous) => (sameSelection(previous, data) ? previous : data))
      if (inputActions) autoContext?.select(inputActions, data)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [url, inputActions, autoContext, reportTitle, sessionId, signal, styleInputFor, visible])

  const askSelection = useCallback(() => {
    if (url === '' || frame.current === null) return
    const origin = originOf(url)
    if (origin === '') return
    frame.current.contentWindow?.postMessage({ type: 'penx:query' }, origin)
  }, [url])

  useEffect(() => { if (autoContext) askSelection() }, [askSelection, inputActions, autoContext])
  useEffect(() => {
    if (!autoContext || inputActions === undefined || sessionId === undefined || input === undefined) return
    const iframe = frame.current
    const origin = originOf(url)
    if (!iframe || !origin || origin === 'null') return
    const isCurrentPanel = () => frame.current === iframe && iframe.isConnected && !signal?.aborted
      && iframe.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    return autoContext.connect(inputActions, sessionId, input, {
      iframe,
      restore() {
        if (!isCurrentPanel()) return
        iframe.focus({ preventScroll: true })
        if (iframe.ownerDocument.activeElement === iframe && isCurrentPanel()) {
          iframe.contentWindow?.postMessage({ type: 'penx:restore-editor-focus' }, origin)
        }
      },
    }, () => setUnsupportedActions(inputActions))
  }, [autoContext, inputActions, sessionId, input?.draft, input?.phase, selection, signal, url])

  const ready = url !== '' && loadedUrl === url
  const syncVisibility = useCallback(() => {
    const origin = originOf(url)
    if (!origin || origin === 'null') return
    frame.current?.contentWindow?.postMessage({ type: 'penx:workspace-visibility', visible }, origin)
  }, [url, visible])
  useEffect(() => { if (ready) syncVisibility() }, [ready, syncVisibility])
  const leading = props.workspaceTitlebarLeading
  const syncTitlebar = useCallback(() => {
    if (leading === undefined) return
    const origin = originOf(url)
    if (!origin || origin === 'null') return
    const message: PenxWorkspaceTitlebarMessage = { type: 'penx:workspace-titlebar', leading }
    frame.current?.contentWindow?.postMessage(message, origin)
  }, [url, leading])
  useEffect(() => { if (ready) syncTitlebar() }, [ready, syncTitlebar])
  const revision = navigation?.revision
  const params = navigation?.params
  const file = params && typeof params === 'object' && 'file' in params ? params.file : undefined
  useEffect(() => {
    if (!ready || !visible || revision === undefined || !isPenxFile(file)) return
    if (sentOpen.current?.url === url && sentOpen.current.revision === revision) return
    const origin = originOf(url)
    const target = frame.current?.contentWindow
    if (!origin || !target) return
    const message: PenxOpenMessage = { type: 'penx:open', file }
    target.postMessage(message, origin)
    sentOpen.current = { url, revision }
  }, [ready, url, visible, revision, file])
  // The warm frame exists only to fill the HTTP cache for the first editor. Holding a
  // second pen.dev instance for the whole session would keep an extra renderer alive.
  useEffect(() => {
    if (!ready) return undefined
    setWarmUrl(url)
    const timer = setTimeout(() => setWarmUrl(current => (current === url ? '' : current)), 45_000)
    return () => clearTimeout(timer)
  }, [ready, url])
  return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
    minWidth: 0, background: surface, color: 'var(--dsw-alias-label-primary, CanvasText)' } },
    h('div', { style: { flex: '1 1 0', position: 'relative', minHeight: 0, overflow: 'hidden' } },
      !ready && h('div', { style: { position: 'absolute', inset: 0, overflow: 'auto', fontSize: 13 } },
        h('div', { 'aria-hidden': true, style: { height: 48, boxSizing: 'border-box', borderBottom: border,
          display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px' } },
          h('span', { style: { width: 52, height: 22, background: tint, borderRadius: 'var(--dsw-radius-sm, 8px)' } }),
          h('span', { style: { width: 30, height: 14, background: tint, borderRadius: 'var(--dsw-radius-xs, 4px)' } }),
        ),
        h('div', { style: { padding: '12px 16px', overflowWrap: 'anywhere', color: muted } },
          error === undefined
            ? h('span', { role: 'status' }, t('openingHome'))
            : h('div', { role: 'alert' },
              h('span', null, error),
              h('button', { type: 'button', style: { ...action, marginInlineStart: 8 },
                onClick: () => {
                  sentOpen.current = null
                  setLoadedUrl('')
                  setHome({})
                  setAttempt(previous => previous + 1)
                } }, t('retry')),
            ),
        ),
      ),
      url !== '' && h('iframe', {
        ref: frame, src: url, title: t('panelTitle'), allow: 'clipboard-write',
        onLoad: () => {
          setLoadedUrl(url)
          syncVisibility()
          askSelection()
          if (ready) syncTitlebar()
        },
        style: { display: 'block', width: '100%', height: '100%', border: 0, background: surface,
          visibility: ready ? 'visible' : 'hidden' },
      }),
      warmUrl !== '' && warmUrl === loadedUrl && h('iframe', {
        src: PEN_EMBED, title: t('warmTitle'), tabIndex: -1, inert: true, 'aria-hidden': true, referrerPolicy: 'no-referrer',
        width: 1, height: 1,
        style: { position: 'absolute', inset: '0 auto auto 0', border: 0, opacity: 0, pointerEvents: 'none' },
      }),
    ),
  )
}
