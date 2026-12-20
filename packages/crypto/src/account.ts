import { fromBase64Url, toBase64Url, utf8 } from '@exedra/protocol'
import { context, derive, hash, mac, open, randomBytes, seal } from './primitives.ts'

/*
 * The account key (AK) is 32 random bytes that only the person's devices know. It encrypts the
 * keyring on the server. A passkey with the WebAuthn PRF extension can unlock it on any device
 * (see unlock.ts), otherwise a device that already has it passes it on through a link. When a
 * device is removed, the account gets a new key.
 */

/** PRF input for every Exedra passkey. Fixed, so any device can ask the authenticator for it. */
export const PRF_SALT = hash(utf8('exedra prf salt v2'))

export function createAccountKey(): Uint8Array {
  return randomBytes(32)
}

export function passkeySecret(prfOutput: Uint8Array): Uint8Array {
  return derive(prfOutput, 'exedra passkey unlock v2')
}

/** The previous format, which cannot be renewed. Only opened, and replaced at the next sign-in. */
export async function wrapAccountKey(
  prfOutput: Uint8Array,
  accountKey: Uint8Array,
  credentialId: string,
): Promise<string> {
  const key = derive(prfOutput, 'exedra account key wrap v2')
  return toBase64Url(await seal(key, context('exedra ak wrap v2', credentialId), accountKey))
}

export async function unwrapAccountKey(
  prfOutput: Uint8Array,
  wrapped: string,
  credentialId: string,
): Promise<Uint8Array> {
  const key = derive(prfOutput, 'exedra account key wrap v2')
  return open(key, context('exedra ak wrap v2', credentialId), fromBase64Url(wrapped))
}

export interface AccountKeys {
  /** Names keyring items, so the server cannot tell which item belongs to which space. */
  itemId: (name: string) => string
  sealItem: (id: string, plaintext: Uint8Array) => Promise<string>
  openItem: (id: string, data: string) => Promise<Uint8Array>
  sealLabel: (label: string) => Promise<string>
  openLabel: (data: string) => Promise<string>
}

export function accountKeys(accountKey: Uint8Array): AccountKeys {
  const idKey = derive(accountKey, 'exedra keyring id v2')
  const itemKey = derive(accountKey, 'exedra keyring v2')
  const labelKey = derive(accountKey, 'exedra device label v2')
  return {
    itemId: (name) => toBase64Url(mac(idKey, utf8(name)).subarray(0, 16)),
    sealItem: async (id, plaintext) =>
      toBase64Url(await seal(itemKey, context('exedra keyring v2', id), plaintext)),
    openItem: (id, data) => open(itemKey, context('exedra keyring v2', id), fromBase64Url(data)),
    sealLabel: async (label) =>
      toBase64Url(await seal(labelKey, context('exedra device label v2'), utf8(label))),
    openLabel: async (data) =>
      new TextDecoder().decode(
        await open(labelKey, context('exedra device label v2'), fromBase64Url(data)),
      ),
  }
}

// ---------- Links ----------

/** What the server sees of a link: it can check the proof but cannot open the transfer. */
export function linkProof(secret: string): string {
  return toBase64Url(derive(fromBase64Url(secret), 'exedra link proof v2'))
}

export async function sealLinkTransfer(
  secret: string,
  accountId: string,
  accountKey: Uint8Array,
): Promise<string> {
  const key = derive(fromBase64Url(secret), 'exedra link transfer v2')
  return toBase64Url(await seal(key, context('exedra link transfer v2', accountId), accountKey))
}

export async function openLinkTransfer(
  secret: string,
  accountId: string,
  transfer: string,
): Promise<Uint8Array> {
  const key = derive(fromBase64Url(secret), 'exedra link transfer v2')
  return open(key, context('exedra link transfer v2', accountId), fromBase64Url(transfer))
}
