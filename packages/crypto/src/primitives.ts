import { ed25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromBase64Url, toBase64Url, utf8 } from '@exedra/protocol'

export class CryptoFormatError extends Error {
  override name = 'CryptoFormatError'
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

export function randomKey(): string {
  return toBase64Url(randomBytes(32))
}

/**
 * Unambiguous encoding of a label and fields for associated data, signatures and MACs: every
 * field carries its length, so no two different field lists produce the same bytes.
 */
export function context(label: string, ...fields: (string | number | Uint8Array)[]): Uint8Array {
  const parts: Uint8Array[] = [utf8(label), new Uint8Array([0])]
  for (const field of fields) {
    const bytes =
      typeof field === 'string'
        ? utf8(field)
        : typeof field === 'number'
          ? utf8(String(field))
          : field
    const len = new Uint8Array(4)
    new DataView(len.buffer).setUint32(0, bytes.length)
    parts.push(len, bytes)
  }
  return concat(parts)
}

export function hash(bytes: Uint8Array): Uint8Array {
  return sha256(bytes)
}

/** The server compares secrets by this hash; it must match the server's implementation. */
export function hashSecret(secret: string): string {
  return toBase64Url(sha256(fromBase64Url(secret)))
}

export function mac(key: Uint8Array, message: Uint8Array): Uint8Array {
  return hmac(sha256, key, message)
}

export function derive(secret: Uint8Array, info: string, length = 32): Uint8Array {
  return hkdf(sha256, secret, undefined, utf8(info), length)
}

const VERSION = 2
const IV_BYTES = 12

type Buf = Uint8Array<ArrayBuffer>

async function importAes(key: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (key.length !== 32) throw new CryptoFormatError('expected a 256-bit key')
  return crypto.subtle.importKey('raw', key as Buf, 'AES-GCM', false, [usage])
}

/** AES-256-GCM with a random nonce. Output: version byte, nonce, ciphertext and tag. */
export async function seal(key: Uint8Array, aad: Uint8Array, plaintext: Uint8Array) {
  const iv = randomBytes(IV_BYTES)
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as Buf, additionalData: aad as Buf },
      await importAes(key, 'encrypt'),
      plaintext as Buf,
    ),
  )
  return concat([new Uint8Array([VERSION]), iv, ct])
}

export async function open(key: Uint8Array, aad: Uint8Array, sealed: Uint8Array) {
  if (sealed.length < 1 + IV_BYTES + 16 || sealed[0] !== VERSION) {
    throw new CryptoFormatError('unsupported ciphertext')
  }
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.subarray(1, 1 + IV_BYTES) as Buf, additionalData: aad as Buf },
      await importAes(key, 'decrypt'),
      sealed.subarray(1 + IV_BYTES) as Buf,
    ),
  )
}

// ---------- Ed25519 keys that several devices share ----------

export interface SigningKeyPair {
  pub: string
  priv: string
}

/** Raw 32-byte keys, so every device can use them whatever its WebCrypto supports. */
export function createSigningKey(): SigningKeyPair {
  const priv = ed25519.utils.randomSecretKey()
  return { pub: toBase64Url(ed25519.getPublicKey(priv)), priv: toBase64Url(priv) }
}

export function signWith(priv: string, message: Uint8Array): string {
  return toBase64Url(ed25519.sign(message, fromBase64Url(priv)))
}

export function verifySignature(pub: string | Uint8Array, message: Uint8Array, sig: string) {
  try {
    const key = typeof pub === 'string' ? fromBase64Url(pub) : pub
    return ed25519.verify(fromBase64Url(sig), message, key)
  } catch {
    return false
  }
}
