import { fromBase64Url, randomId, toBase64Url, utf8 } from '@exedra/protocol'

export const LINK_SECRET_BYTES = 32

export function createLinkSecret(): string {
  return randomId(LINK_SECRET_BYTES)
}

async function sha256(parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const buf = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    buf.set(p, o)
    o += p.length
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf))
}

/** The server only stores this hash, so it cannot complete a link on its own. */
export async function hashLinkSecret(secret: string): Promise<string> {
  return toBase64Url(await sha256([utf8('exedra link v1'), fromBase64Url(secret)]))
}

/** Six digits shown on both devices so the person can confirm they scanned the right code. */
export async function linkControlCode(secret: string): Promise<string> {
  const h = await sha256([utf8('exedra link control v1'), fromBase64Url(secret)])
  const n = ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0
  const digits = String(n % 1_000_000).padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

export interface LinkTarget {
  userId: string
  linkId: string
  secret: string
}

export function buildLinkUrl(origin: string, target: LinkTarget): string {
  return `${origin}/#/link/${target.userId}/${target.linkId}/${target.secret}`
}

export function parseLinkUrl(text: string): LinkTarget | null {
  const match =
    /#\/link\/([A-Za-z0-9_-]{8,64})\/([A-Za-z0-9_-]{8,64})\/([A-Za-z0-9_-]{40,64})\s*$/.exec(
      text.trim(),
    )
  if (!match) return null
  return { userId: match[1]!, linkId: match[2]!, secret: match[3]! }
}
