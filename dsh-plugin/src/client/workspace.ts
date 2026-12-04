/**
 * The full-window PenX workspace page: anchors the editor from the persistent
 * shell, clears the macOS traffic lights, and registers the workspace slots.
 */
import type { ClientContext, MainPanelProps, Slots } from '../dsh-api'
import { Panel, type PenxPanelProps } from './panel'
import { PenxIcon, surface, WORKSPACE_ID } from './shared'

const React = require('react') as typeof import('react')
const h = React.createElement
const { useEffect, useLayoutEffect, useRef, useState } = React

export interface WorkspaceProps extends MainPanelProps {
  readonly useDocumentPortal: () => React.FC<React.PropsWithChildren>
  readonly styleInputFor: NonNullable<PenxPanelProps['styleInputFor']>
}

export function WorkspaceAnchor(): React.ReactElement {
  return h('div', { 'aria-hidden': true, 'data-penx-workspace-anchor': '', style: { flex: '1 1 0' } })
}

export function Workspace({ useDocumentPortal, usePanelInfo, useSessions, styleInputFor }: WorkspaceProps): React.ReactElement {
  const DocumentPortal = useDocumentPortal()
  const darwin = document.documentElement.dataset.platform === 'darwin'
  const visible = usePanelInfo(info => info.activePanelId === WORKSPACE_ID)
  const sessionId = useSessions(state => Object.values(state.byId)
    .find(session => (session.retainedBy.mainView ?? 0) > 0)?.id)
  const [opened, setOpened] = useState(visible)
  const [signal, setSignal] = useState<AbortSignal>()
  const [titlebarLeading, setTitlebarLeading] = useState<number>()
  const section = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (!visible) return
    const view = section.current
    const placeholder = document.querySelector<HTMLElement>('[data-penx-workspace-anchor]')
    const frame = darwin ? placeholder?.offsetParent : view?.offsetParent
    if (!view || !placeholder || !frame) return
    const root = document.documentElement
    const resize = () => {
      const { left, top, width, height } = placeholder.getBoundingClientRect()
      const host = frame.getBoundingClientRect()
      Object.assign(view.style, { left: `${darwin ? left : left - host.left}px`, top: `${darwin ? top : top - host.top}px`,
        width: `${width}px`, height: `${height}px` })
      if (!darwin) return
      // A drawer makes its main column inert. The portalled workspace belongs to that column too.
      view.inert = placeholder.closest('[inert]') !== null
      const css = getComputedStyle(placeholder)
      // The collapsed seat unmounts before the opening sidebar has cleared the traffic lights.
      const trafficLights = root.hasAttribute('data-fullscreen') ? 0 : 88
      const clearance = Math.max(trafficLights, parseFloat(css.getPropertyValue('--dsh-frame-leading-clearance')) || 0)
      const strip = parseFloat(css.getPropertyValue('--dsh-frame-top-clearance')) || 0
      setTitlebarLeading(top < host.top + strip ? Math.min(width, Math.max(0, host.left + clearance - left)) : 0)
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(placeholder)
    observer.observe(frame)
    const chrome = darwin ? new MutationObserver(resize) : undefined
    chrome?.observe(root, { attributeFilter: ['data-fullscreen'] })
    chrome?.observe(frame, { attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer'] })
    return () => {
      observer.disconnect()
      chrome?.disconnect()
    }
  }, [visible, darwin])
  useEffect(() => { if (visible) setOpened(true) }, [visible])
  useEffect(() => {
    if (!opened) return
    const lifetime = new AbortController()
    setSignal(lifetime.signal)
    return () => { lifetime.abort() }
  }, [opened])

  const panel = h('section', { ref: section, 'aria-label': 'PenX', hidden: !visible, style: {
    position: darwin ? 'fixed' : 'absolute', boxSizing: 'border-box', overflow: 'hidden',
    paddingTop: titlebarLeading === undefined ? 'var(--dsh-frame-top-clearance, 0px)' : 0, background: surface,
  } }, signal && h(Panel, { workspaceSignal: signal, workspaceVisible: visible,
    workspaceTitlebarLeading: titlebarLeading, sessionId, styleInputFor }))
  // Keep the persistent iframe at the document's normal stacking level, below the shell's
  // window controls. The iframe paints the entire backdrop in a single compositor surface.
  return darwin ? h(DocumentPortal, null, panel) : panel
}

export function registerWorkspace(ctx: ClientContext, slots: Slots): void {
  ctx.inject?.(['layout', 'sessions'], scope => {
    const layout = scope.get('layout')
    const sessions = scope.get('sessions')
    if (!layout || typeof layout.selectPanel !== 'function' || !sessions) return

    const styleInputFor: WorkspaceProps['styleInputFor'] = sessionId => {
      if (layout.panelInfo.getSnapshot().activePanelId !== WORKSPACE_ID
        || (sessions.retainInfo(sessionId).getSnapshot().retainedBy.mainView ?? 0) === 0) return undefined
      const session = sessions.scope(sessionId)
      return session?.get('conversation')?.input.for(session)
    }

    // The main slot unmounts on navigation. Anchor the editor from the persistent
    // shell so switching pages cannot interrupt a save already in flight.
    scope.effect(() => slots.inject('shell.overlay', () => slots.register({
      name: 'shell.overlay', id: WORKSPACE_ID, inject: () => ({ styleInputFor }),
    }, Workspace)), 'dsh-penx: workspace editor')
    scope.effect(() => {
      const dispose = slots.inject('main', () => slots.register({
        name: 'main', key: WORKSPACE_ID,
      }, WorkspaceAnchor))
      return () => {
        if (layout.panelInfo.getSnapshot().activePanelId === WORKSPACE_ID) layout.selectPanel(null)
        dispose()
      }
    }, 'dsh-penx: workspace page')
    scope.effect(() => slots.inject('sidebar.panellist', () => slots.register({
      name: 'sidebar.panellist', id: WORKSPACE_ID, label: 'PenX', order: 30,
    }, PenxIcon)), 'dsh-penx: workspace entry')
  })
}
