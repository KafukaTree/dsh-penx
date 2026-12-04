/** Revision hashing, opaque ids/capabilities, constant-time token compare, blank drafts. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { DOC_VERSION } from '../design/document'

export const revisionOf = (raw: Buffer | string) => createHash('sha256').update(raw).digest('hex')
export const identifier = (bytes = 12) => randomBytes(bytes).toString('hex')
export const capability = () => randomBytes(32).toString('base64url')

export function equalToken(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const blankDraft = () => ({ data: { version: DOC_VERSION, children: [] }, revision: revisionOf(`{"version": "${DOC_VERSION}", "children": []}`) })
