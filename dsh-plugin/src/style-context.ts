import type { InputActions } from './dsh-api'
import { t } from './client/locale'

export type StyleInput = Pick<InputActions, 'insertQuote'>

export function attachPenxStyle(input: StyleInput | undefined, style: unknown): string | undefined {
  if (style === null || typeof style !== 'object' || !('id' in style) || !('name' in style)
    || typeof style.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u.test(style.id)
    || typeof style.name !== 'string' || style.name.length > 120 || /[\p{Cc}\u2028\u2029]/u.test(style.name)
    || style.name.trim() === '') return t('styleInvalid')
  if (typeof input?.insertQuote !== 'function') return t('styleNeedsEditable')

  const name = style.name.trim()
  const guide = `style/${style.id}`
  const text = `本次设计使用 PenX 风格「${name}」。请先调用 read_penx_skill，传入 ${JSON.stringify({ name: guide })}，再按返回的指南设计。`
  return input.insertQuote(text, { label: `风格 · ${name}`, title: `PenX 风格 · ${name}`, body: text })
    ? undefined : t('styleUnavailable')
}
