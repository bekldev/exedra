import { utf8 } from '@exedra/protocol'

const IV_BYTES = 12

/**
 * Creates the key that encrypts everything this device keeps locally. It is not extractable, so
 * page scripts can use it but can never read its raw bytes.
 */
export function createStorageKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** Encrypts a record. The slot name is bound as associated data so records cannot be swapped. */
export async function sealRecord(
  key: CryptoKey,
  slot: string,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(slot) as Uint8Array<ArrayBuffer> },
      key,
      plaintext as Uint8Array<ArrayBuffer>,
    ),
  )
  const out = new Uint8Array(IV_BYTES + ct.length)
  out.set(iv)
  out.set(ct, IV_BYTES)
  return out
}

export async function openRecord(
  key: CryptoKey,
  slot: string,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  const iv = sealed.subarray(0, IV_BYTES) as Uint8Array<ArrayBuffer>
  const ct = sealed.subarray(IV_BYTES)
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(slot) as Uint8Array<ArrayBuffer> },
      key,
      ct as Uint8Array<ArrayBuffer>,
    ),
  )
}
