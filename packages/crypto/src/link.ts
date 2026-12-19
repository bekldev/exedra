import { fromBase64Url, randomId, utf8 } from '@exedra/protocol'
import { concat, hash } from './primitives.ts'

export const LINK_SECRET_BYTES = 32

export function createLinkSecret(): string {
  return randomId(LINK_SECRET_BYTES)
}

/** Six digits shown on both devices so the person can confirm they scanned the right code. */
export function linkControlCode(secret: string): string {
  const h = hash(concat([utf8('exedra link control v1'), fromBase64Url(secret)]))
  const n = ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0
  const digits = String(n % 1_000_000).padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

export interface LinkTarget {
  accountId: string
  linkId: string
  secret: string
}

export function buildLinkUrl(origin: string, target: LinkTarget): string {
  return `${origin}/#/link/${target.accountId}/${target.linkId}/${target.secret}`
}

export function parseLinkUrl(text: string): LinkTarget | null {
  const match =
    /#\/link\/([A-Za-z0-9_-]{8,64})\/([A-Za-z0-9_-]{8,64})\/([A-Za-z0-9_-]{40,64})\s*$/.exec(
      text.trim(),
    )
  if (!match) return null
  return { accountId: match[1]!, linkId: match[2]!, secret: match[3]! }
}
