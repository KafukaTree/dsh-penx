/**
 * Client-side message catalogue for dsh-penx.
 *
 * The Chinese strings are the originals and stay byte-identical, so a Chinese UI
 * looks exactly as before; English is the added translation. Text is resolved
 * through DSH's client locale service when it is present, and always falls back to
 * the Chinese original (so the panel still renders if the service is missing).
 */
import type { LocaleService } from '../dsh-api'

// A running 0.4.11 client can still own the package-name namespace during an upgrade.
const NAMESPACE = 'dsh-penx-panel'

export const zh = {
  panelTitle: 'PenX 画板',
  warmTitle: 'PenX 编辑器预热',
  guideDescription: '本机 .pen 文件、草稿与设计系统',
  openingHome: '正在打开家园…',
  retry: '重试',
  openHomeFailed: '打开家园失败（{status}）',
  noHomeUrl: '本机接口没有返回家园地址',
  styleNeedsVisible: '请在当前可见的 PenX 画板中添加风格。',
  unreadableBoard: '无法读取本机画板',
  openingPenx: '正在打开 PenX…',
  styleUnavailable: '当前会话暂时无法添加风格。',
  styleNeedsEditable: '请先打开一个可编辑的会话，再添加风格。',
  styleInvalid: '这个 PenX 风格无效。',
  canvasTitle: 'PenX 画布',
  untitledObject: '未命名对象',
  andNMore: ' 等 {count} 个对象',
} as const

export const en: Record<MessageKey, string> = {
  panelTitle: 'PenX board',
  warmTitle: 'PenX editor warm-up',
  guideDescription: 'Local .pen files, drafts, and design systems',
  openingHome: 'Opening the home page…',
  retry: 'Retry',
  openHomeFailed: 'Could not open the home page ({status})',
  noHomeUrl: 'The local bridge returned no home URL',
  styleNeedsVisible: 'Add a style from the visible PenX board.',
  unreadableBoard: 'This local board cannot be read',
  openingPenx: 'Opening PenX…',
  styleUnavailable: 'This session cannot accept a style right now.',
  styleNeedsEditable: 'Open an editable session before adding a style.',
  styleInvalid: 'This PenX style is not valid.',
  canvasTitle: 'PenX canvas',
  untitledObject: 'Untitled object',
  andNMore: ' and {count} more',
}

export type MessageKey = keyof typeof zh

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string

const fill = (text: string, params?: Record<string, string | number>): string => {
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (match, name: string) => (name in params ? String(params[name]) : match))
}

const fallback: Translate = (key, params) => fill(zh[key], params)
let active = fallback

/** Register the catalogue with the client locale service and route `t` through it. */
export function installLocale(locale: LocaleService | undefined): (() => void) | undefined {
  if (locale === undefined) return
  const unregister = locale.register(NAMESPACE, { zh, en })
  const translate = locale.bind(NAMESPACE)
  active = (key, params) => {
    const value = translate(key)
    return fill(value === key ? zh[key] : value, params)
  }
  return () => {
    active = fallback
    unregister()
  }
}

/** Translate one of the client's messages; falls back to the Chinese original. */
export const t: Translate = (key, params) => active(key, params)
