import { fromBase64Url, toBase64Url } from '@exedra/protocol'
import { suiteImpl } from './mls.ts'
import { CryptoFormatError, concat, context, derive, open, seal } from './primitives.ts'

/*
 * Ways to unlock the account key. Every passkey, device and recovery code has a secret of its own
 * and derives two keys from it: an X-Wing key pair (post-quantum hybrid) and a symmetric key. The
 * public key and the symmetric key go into the encrypted keyring. With them, any device can seal a
 * new account key for all the others, without their secrets and without the person's help.
 *
 * Someone who copied the old account key knows both, but not the private key, so they cannot open
 * the copy. The server sees the copies, but without the symmetric key it cannot pass off an
 * account key of its own.
 */

const SUITE = 'MLS_256_XWING_AES256GCM_SHA512_Ed25519' as const
const ACCOUNT_KEY_BYTES = 32
/** Version byte, nonce, key and tag: copies made before account keys could be renewed. */
const LEGACY_BYTES = 1 + 12 + ACCOUNT_KEY_BYTES + 16

/** What the other devices need to know to seal an account key for this way to unlock. */
export interface UnlockKeys {
  pub: string
  auth: string
}

export interface UnlockAddress {
  /** `passkey:<credential id>`, `device:<device id>` or `recovery`. */
  name: string
  /** Counts the account's keys; a copy only opens as the one it was made for. */
  epoch: number
}

async function keyPair(secret: Uint8Array) {
  const { hpke } = await suiteImpl(SUITE)
  return { hpke, ...(await hpke.deriveKeyPair(derive(secret, 'exedra unlock kem v2'))) }
}

const authKey = (secret: Uint8Array) => derive(secret, 'exedra unlock auth v2')
const info = (a: UnlockAddress) => context('exedra unlock v2', a.name, a.epoch)

export async function unlockKeys(secret: Uint8Array): Promise<UnlockKeys> {
  const { hpke, publicKey } = await keyPair(secret)
  return {
    pub: toBase64Url(await hpke.exportPublicKey(publicKey)),
    auth: toBase64Url(authKey(secret)),
  }
}

export async function sealAccountKey(
  to: UnlockKeys,
  address: UnlockAddress,
  accountKey: Uint8Array,
): Promise<string> {
  const { hpke } = await suiteImpl(SUITE)
  const inner = await seal(fromBase64Url(to.auth), info(address), accountKey)
  const pub = await hpke.importPublicKey(fromBase64Url(to.pub))
  const { ct, enc } = await hpke.seal(pub, inner, info(address))
  const len = new Uint8Array(2)
  new DataView(len.buffer).setUint16(0, enc.length)
  return toBase64Url(concat([len, enc, ct]))
}

/** Throws unless the copy was made for this secret by someone who could read the keyring. */
export async function openAccountKey(
  secret: Uint8Array,
  address: UnlockAddress,
  data: string,
): Promise<Uint8Array> {
  const bytes = fromBase64Url(data)
  if (bytes.length < 2) throw new CryptoFormatError('account key copy too short')
  const encLen = new DataView(bytes.buffer, bytes.byteOffset, 2).getUint16(0)
  const { hpke, privateKey } = await keyPair(secret)
  const inner = await hpke.open(
    privateKey,
    bytes.subarray(2, 2 + encLen),
    bytes.subarray(2 + encLen),
    info(address),
  )
  const accountKey = await open(authKey(secret), info(address), inner)
  if (accountKey.length !== ACCOUNT_KEY_BYTES) throw new CryptoFormatError('not an account key')
  return accountKey
}

/** Copies in the previous format have no public key, so they end with the first renewal. */
export function isLegacyCopy(data: string): boolean {
  return fromBase64Url(data).length === LEGACY_BYTES
}
