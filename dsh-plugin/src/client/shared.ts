/**
 * Shared pieces of the dsh-penx client half: layout constants, the icon, the
 * bridge-home request helpers, and small guards used by the panel and workspace.
 */
import penxIconBase64 from '../../icon.svg'
import type { PenxSelection } from '../selection/client'
import { t } from './locale'

const React = require('react') as typeof import('react')
const h = React.createElement


export const PANEL_ID = 'dsh-penx:panel'
export const WORKSPACE_ID = 'dsh-penx:workspace'

/** What the panel knows about where the home page lives. */
export interface HomeState {
  readonly url?: string
  readonly error?: string
}

export const PEN_EMBED = 'https://app.pen.dev/new?embed'
export const surface = 'var(--dsw-alias-bg-layer-2, Canvas)'
export const muted = 'var(--dsw-alias-label-secondary, currentColor)'
export const tint = 'var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent))'
export const border = '1px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 20%, transparent))'
export const action: import('react').CSSProperties = {
  padding: '3px 8px', border, borderRadius: 'var(--dsw-radius-sm, 8px)',
  background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit',
}

const penxIconMask = `url("data:image/svg+xml;base64,${penxIconBase64}") center / contain no-repeat alpha`

export function PenxIcon({ size = 16 }: { size?: number } = {}): React.ReactElement {
  return h('span', {
    'aria-hidden': true,
    style: { display: 'inline-block', width: size, height: size, backgroundColor: 'currentColor', mask: penxIconMask },
  })
}

export function sameSelection(left: PenxSelection | null, right: PenxSelection | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

export interface SidebarHome {
  token?: string
  opening?: Promise<string>
}

const openedHomes = new WeakMap<AbortSignal, SidebarHome>()

export function releasePanelHome(sidebarToken: string): void {
  void fetch('/dsh-penx/close', {
    method: 'POST', keepalive: true,
    headers: { 'x-dsh-penx': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ sidebarToken }),
  }).catch(() => {})
}

export async function requestPanelHome(home?: SidebarHome, signal?: AbortSignal): Promise<string> {
  const response = await fetch('/dsh-penx/home', {
    method: 'POST',
    headers: { 'x-dsh-penx': '1', ...home && { 'x-dsh-penx-sidebar': home.token ?? '1' } },
  })
  const answer = await response.json().catch(() => ({})) as { url?: unknown; error?: unknown; sidebarToken?: unknown }
  if (!response.ok) throw new Error(typeof answer.error === 'string' ? answer.error : t('openHomeFailed', { status: response.status }))
  if (home && typeof answer.sidebarToken === 'string') {
    if (signal?.aborted) releasePanelHome(answer.sidebarToken)
    else home.token = answer.sidebarToken
  }
  if (typeof answer.url !== 'string' || answer.url === '') throw new Error(t('noHomeUrl'))
  const target = new URL(answer.url)
  if (window.origin && window.origin !== 'null') target.searchParams.set('parentOrigin', window.origin)
  return target.href
}

export function openPanelHome(signal?: AbortSignal): Promise<string> {
  if (!signal) return requestPanelHome()
  const existing = openedHomes.get(signal)
  const home = existing ?? {}
  if (!existing) {
    openedHomes.set(signal, home)
    signal.addEventListener('abort', () => {
      if (home.token !== undefined) releasePanelHome(home.token)
    }, { once: true })
  }
  return home.opening ??= requestPanelHome(home, signal).finally(() => { home.opening = undefined })
}

export interface PenxWorkspaceTitlebarMessage {
  readonly type: 'penx:workspace-titlebar'
  readonly leading: number
}
