/**
 * dsh-penx client half (entry).
 *
 * Mounts the local PenX home in the main workspace and in the Session's right
 * sidebar, and wires the sent-selection preview. The bundle is wrapped by build.mjs
 * into the loader call DSH's renderer runs, so `require("react")` resolves against
 * the loader's provided React. Components live in client/panel.ts,
 * client/workspace.ts, and client/quote.ts.
 */
import type { ClientContext, Slots } from './dsh-api'
import { createSelectionContext } from './selection/client'
import { selectionReferenceRule } from './selection/protocol'
import { createPenxTitles, PENX_KIND, PenxTitle, registerPenxFileEntry } from './sidebar-entry'
import { installLocale, t } from './client/locale'
import { Panel } from './client/panel'
import { SentSelectionQuote } from './client/quote'
import { PenxIcon, PANEL_ID } from './client/shared'
import { registerWorkspace } from './client/workspace'

function apply(ctx: ClientContext): void {
  const slots = ctx.get('slots')
  const sidebarTabs = ctx.get('sidebarRightTabs')
  const conversation = ctx.get('uiConversation')
  if (slots === undefined) throw new Error('dsh-penx: the composition provides no "slots"')
  if (sidebarTabs === undefined) throw new Error('dsh-penx: the composition provides no "sidebarRightTabs"')
  if (conversation === undefined) throw new Error('dsh-penx: the composition provides no "uiConversation"')

  ctx.effect(() => installLocale(ctx.get('locale')), 'dsh-penx: panel locale')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `span[data-quote-popover]:has(> span:first-child + span + span:last-child:empty) > span:nth-child(2) {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }`
    document.head.append(style)
    return () => { style.remove() }
  }, 'dsh-penx: draft selection preview style')

  ctx.effect(() => conversation.userText.register(selectionReferenceRule), 'dsh-penx: sent selection rule')
  ctx.effect(() => slots.inject('conversation.user.text.node', () => slots.register({
    name: 'conversation.user.text.node', key: selectionReferenceRule.id,
  }, SentSelectionQuote)), 'dsh-penx: sent selection preview')

  ctx.effect(() => sidebarTabs.register({
    id: PANEL_ID,
    kind: PENX_KIND,
    priority: 'extension',
    keepMounted: true,
    title: () => t('panelTitle'),
    guide: [{
      id: PENX_KIND,
      order: 20,
      title: () => t('panelTitle'),
      description: () => t('guideDescription'),
      icon: PenxIcon,
    }],
  }), 'dsh-penx: sidebar tab')

  const selectionContext = createSelectionContext()
  const titles = createPenxTitles()
  ctx.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
    name: 'sidebar.right.pane.tab',
    key: PANEL_ID,
    inject: () => ({ selectionContext, reportTitle: titles.reportTitle }),
  }, Panel)), 'dsh-penx: panel body')
  ctx.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
    name: 'sidebar.right.pane.tab.title', key: PANEL_ID,
    inject: () => ({ hooks: { penxTitles: titles.source } }),
  }, PenxTitle)), 'dsh-penx: panel title')
  registerPenxFileEntry(ctx, slots)
  registerWorkspace(ctx, slots)
}

const name = 'dsh-penx'
const inject = ['slots', 'sidebarRightTabs', 'uiConversation']

export { apply, inject, name }
