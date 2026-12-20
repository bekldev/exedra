import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from '@exedra/protocol'
import type { PushAddress, PushSender } from './ports.ts'

/*
 * Web Push (RFC 8030) with encrypted payloads (RFC 8291) and VAPID (RFC 8292). All keys are
 * derived from the session signing key, so a server needs no further secret. Changing that key
 * invalidates every push address; apps notice the new public key and subscribe again.
 */

type Bytes = Uint8Array<ArrayBuffer>

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
/** PKCS#8 wrapper for a bare P-256 private key; the 32 key bytes follow. */
const PKCS8_P256 = fromHex('3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420')
/** Addresses are padded to this size, so their length does not tell them apart. */
const SEALED_BYTES = 2048
/** Payloads are padded to this size before encryption. */
const PAYLOAD_BYTES = 256
const VAPID_TTL_S = 12 * 3600
const SEND_TIMEOUT_MS = 10_000

function fromHex(hex: string): Bytes {
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)))
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

async function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', ikm as Bytes, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as Bytes, info: info as Bytes },
    key,
    length * 8,
  )
  return new Uint8Array(bits)
}

/** Remembers the result for each secret; a process normally uses just one. */
function perSecret<T>(derive: (secret: string) => Promise<T>): (secret: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>()
  return (secret) => {
    let value = cache.get(secret)
    if (!value) {
      value = derive(secret)
      cache.set(secret, value)
    }
    return value
  }
}

// ---------- VAPID: who sends the push ----------

const vapidKeys = perSecret(async (secret) => {
  const seed = await hkdf(utf8(secret), new Uint8Array(0), utf8('exedra push vapid v1'), 48)
  let n = 0n
  for (const b of seed) n = (n << 8n) | BigInt(b)
  const scalar = fromHex(((n % (P256_ORDER - 1n)) + 1n).toString(16).padStart(64, '0'))
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
  const pkcs8 = concat(PKCS8_P256, scalar)
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, algorithm, true, ['sign'])
  const jwk = (await crypto.subtle.exportKey('jwk', privateKey)) as JsonWebKey
  const point = concat(new Uint8Array([4]), fromBase64Url(jwk.x!), fromBase64Url(jwk.y!))
  return { privateKey, publicKey: toBase64Url(point) }
})

/** The server's public key. Browsers tie every push address to it. */
export async function pushPublicKey(secret: string): Promise<string> {
  return (await vapidKeys(secret)).publicKey
}

export async function vapidHeader(
  secret: string,
  audience: string,
  subject: string,
  now: number,
): Promise<string> {
  const { privateKey, publicKey } = await vapidKeys(secret)
  const part = (value: unknown) => toBase64Url(utf8(JSON.stringify(value)))
  const exp = Math.floor(now / 1000) + VAPID_TTL_S
  const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp, sub: subject })}`
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    utf8(body) as Bytes,
  )
  return `vapid t=${body}.${toBase64Url(new Uint8Array(signature))}, k=${publicKey}`
}

// ---------- Sealed push addresses ----------

const sealKey = perSecret(async (secret) => {
  const raw = await hkdf(utf8(secret), new Uint8Array(0), utf8('exedra push address v1'), 32)
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
})

/** Binds a sealed address to one device in one space. */
export function pushContext(spaceId: string, mdid: string): string {
  return `${spaceId}:${mdid}`
}

/**
 * The same device has the same push address in every space, which would link its pseudonyms.
 * Each space therefore stores it under a key that is not in any database, with a fresh nonce
 * and a fixed length, so stored addresses cannot be compared.
 */
export async function sealPushAddress(
  secret: string,
  context: string,
  address: PushAddress,
): Promise<string> {
  const plain = utf8(JSON.stringify(address))
  if (plain.length >= SEALED_BYTES) throw new Error('exedra:bad_request')
  const padded = new Uint8Array(SEALED_BYTES).fill(0x20)
  padded.set(plain)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(context) as Bytes },
    await sealKey(secret),
    padded,
  )
  return toBase64Url(concat(iv, new Uint8Array(sealed)))
}

export async function openPushAddress(
  secret: string,
  context: string,
  sealed: string,
): Promise<PushAddress> {
  const bytes = fromBase64Url(sealed) as Bytes
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: utf8(context) as Bytes },
    await sealKey(secret),
    bytes.subarray(12),
  )
  return JSON.parse(fromUtf8(new Uint8Array(plain))) as PushAddress
}

// ---------- Payload encryption ----------

/** Encrypts a payload so that only the browser can read it, not the push service. */
export async function encryptPayload(
  address: Pick<PushAddress, 'p256dh' | 'auth'>,
  payload: Uint8Array,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
  sender?: CryptoKeyPair,
): Promise<Bytes> {
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const pair =
    sender ?? ((await crypto.subtle.generateKey(curve, true, ['deriveBits'])) as CryptoKeyPair)
  const senderPublic = new Uint8Array(
    (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
  )
  const receiverPublic = fromBase64Url(address.p256dh) as Bytes
  const receiver = await crypto.subtle.importKey('raw', receiverPublic, curve, false, [])
  // The Workers types call this field `$public`; the runtime follows the standard.
  const ecdh = { name: 'ECDH', public: receiver }
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, pair.privateKey, 256))
  const info = concat(utf8('WebPush: info\0'), receiverPublic, senderPublic)
  const ikm = await hkdf(shared, fromBase64Url(address.auth), info, 32)
  const key = await hkdf(ikm, salt, utf8('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(ikm, salt, utf8('Content-Encoding: nonce\0'), 12)
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt'])
  const record = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      aes,
      concat(payload, new Uint8Array([2])),
    ),
  )
  const recordSize = new Uint8Array([0, 0, 16, 0])
  return concat(salt, recordSize, new Uint8Array([senderPublic.length]), senderPublic, record)
}

// ---------- Sending ----------

/** Whether the address belongs to a known push service, so the server never calls other hosts. */
export function isPushEndpoint(endpoint: string, hosts: readonly string[]): boolean {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false
  return hosts.some((h) => (h.startsWith('.') ? url.hostname.endsWith(h) : url.hostname === h))
}

export function createWebPushSender(secret: string): PushSender {
  return {
    async send(address, payload, options) {
      const json = JSON.stringify(payload).padEnd(PAYLOAD_BYTES)
      const response = await fetch(address.endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: await vapidHeader(
            secret,
            new URL(address.endpoint).origin,
            address.origin,
            Date.now(),
          ),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(options.ttlSeconds),
          Urgency: 'high',
        },
        body: await encryptPayload(address, utf8(json)),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      })
      await response.body?.cancel()
      if (response.status === 404 || response.status === 410) return 'gone'
      return response.ok ? 'sent' : 'failed'
    },
  }
}
