import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from '@exedra/protocol'

const keyCache = new Map<string, Promise<CryptoKey>>()

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret)
  if (!key) {
    if (secret.length < 32) throw new Error('signing key is too short')
    key = crypto.subtle.importKey(
      'raw',
      utf8(secret) as Uint8Array<ArrayBuffer>,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    )
    keyCache.set(secret, key)
  }
  return key
}

export type TokenPurpose = 'session' | 'register' | 'login' | 'link' | 'member' | 'ticket'

interface TokenBase {
  p: TokenPurpose
  e: number
}

export async function signToken<T extends TokenBase>(secret: string, payload: T): Promise<string> {
  const body = toBase64Url(utf8(JSON.stringify(payload)))
  const mac = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    utf8(body) as Uint8Array<ArrayBuffer>,
  )
  return `${body}.${toBase64Url(new Uint8Array(mac))}`
}

export async function verifyToken<T extends TokenBase>(
  secret: string,
  token: string,
  purpose: TokenPurpose,
  now: number,
): Promise<T | null> {
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [body, mac] = parts as [string, string]
  let macBytes: Uint8Array
  try {
    macBytes = fromBase64Url(mac)
  } catch {
    return null
  }
  const ok = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    macBytes as Uint8Array<ArrayBuffer>,
    utf8(body) as Uint8Array<ArrayBuffer>,
  )
  if (!ok) return null
  try {
    const payload = JSON.parse(fromUtf8(fromBase64Url(body))) as T
    if (payload.p !== purpose || typeof payload.e !== 'number' || payload.e < now) return null
    return payload
  } catch {
    return null
  }
}

export interface SessionToken extends TokenBase {
  p: 'session'
  /** Account id. */
  a: string
  d: string
  s: string
}

export interface ChallengeToken extends TokenBase {
  p: 'register' | 'login' | 'link'
  c: string
  a?: string
  d?: string
  l?: string
}

/** Short-lived proof that a device is a member of a space. Carries only pseudonyms. */
export interface MemberToken extends TokenBase {
  p: 'member'
  s: string
  m: string
  d: string
}

/** Lets an account create or join one space without telling the account which one. */
export interface TicketToken extends TokenBase {
  p: 'ticket'
  c: string
}
