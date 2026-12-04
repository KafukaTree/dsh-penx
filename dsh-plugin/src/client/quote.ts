/**
 * The preview DSH renders for a sent PenX selection reference.
 */
import type { SelectionQuoteData } from '../selection/protocol'

const React = require('react') as typeof import('react')
const h = React.createElement
const { HoverCard } = require('@deepseek-ai/dsh-client-ui-primitives/client') as {
  HoverCard: React.ComponentType<{
    readonly anchor: React.ReactNode
    readonly content: React.ReactNode
    readonly inline?: boolean
    readonly grouped?: boolean
    readonly fitContent?: boolean
    readonly openDelayMs?: number
  }>
}

export function SentSelectionQuote({ node }: { node: { data: SelectionQuoteData } }): React.ReactElement {
  const { label, json } = node.data
  return h(HoverCard, {
    inline: true, grouped: true, fitContent: true, openDelayMs: 0,
    anchor: h('span', {
      tabIndex: 0, 'data-quote-preview': '',
      style: {
        display: 'inline-flex', alignItems: 'baseline', gap: 4, boxSizing: 'border-box',
        maxWidth: 'min(80%, 300px)', margin: 0, padding: 0, verticalAlign: 'baseline',
        color: 'var(--dsw-alias-state-business-primary)',
        fontSize: 'var(--dsh-content-font-size, 14px)',
        lineHeight: 'calc(20px + var(--dsh-content-font-delta, 0px))',
      },
    }, h('svg', {
      width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true,
      style: { alignSelf: 'center', flex: 'none', userSelect: 'none', pointerEvents: 'none' },
    }, h('path', { d: 'M3 4h5v5l-2 3H4l2-3H3V4Zm6 0h5v5l-2 3h-2l2-3H9V4Z' })), h('span', {
      'data-quote-preview-text': '',
      style: { minWidth: 0, overflow: 'hidden', textAlign: 'left', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
    }, label)),
    content: h('pre', {
      'data-quote-popover': '',
      style: {
        margin: 0, padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 13, lineHeight: '20px',
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text',
      },
    }, json),
  })
}
