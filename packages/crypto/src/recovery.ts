import { fromBase64Url, toBase64Url } from '@exedra/protocol'
import { context, derive, open, randomBytes, seal } from './primitives.ts'

/*
 * A recovery code unlocks the account key without PRF support or a second device. The server
 * stores the account key sealed with a key derived from the code, and hands it only to a signed-in
 * session. The code carries 160 random bits, so the sealed copy cannot be opened by guessing and
 * no slow password hash is needed.
 */

const CODE_BYTES = 20
const CODE_CHARS = 32
/** Crockford's base32: no I, L, O or U, so the code survives being written down by hand. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A new code in eight groups of four characters. */
export function createRecoveryCode(): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of randomBytes(CODE_BYTES)) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(value >>> bits) & 31]!
    }
    value &= (1 << bits) - 1
  }
  return out.match(/.{4}/g)!.join('-')
}

/** The bytes of a typed code, forgiving about case, separators and lookalike characters. */
function parseRecoveryCode(code: string): Uint8Array | null {
  const text = code
    .toUpperCase()
    .replace(/[\s\-–—]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (text.length !== CODE_CHARS) return null
  const bytes = new Uint8Array(CODE_BYTES)
  let bits = 0
  let value = 0
  let i = 0
  for (const char of text) {
    const digit = ALPHABET.indexOf(char)
    if (digit < 0) return null
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes[i++] = value >>> bits
      value &= (1 << bits) - 1
    }
  }
  return bytes
}

export function isRecoveryCode(code: string): boolean {
  return parseRecoveryCode(code) !== null
}

function codeBytes(code: string): Uint8Array {
  const bytes = parseRecoveryCode(code)
  if (!bytes) throw new Error('not a recovery code')
  return bytes
}

function recoveryKey(code: string): Uint8Array {
  return derive(codeBytes(code), 'exedra recovery wrap v2')
}

/** The secret a code stands for, see unlock.ts. */
export function recoverySecret(code: string): Uint8Array {
  return derive(codeBytes(code), 'exedra recovery unlock v2')
}

/** The previous format, which cannot be renewed. Only opened, and replaced when used. */
export async function sealRecovery(
  code: string,
  accountId: string,
  accountKey: Uint8Array,
): Promise<string> {
  return toBase64Url(
    await seal(recoveryKey(code), context('exedra recovery v2', accountId), accountKey),
  )
}

/** Throws if the code does not belong to this sealed copy. */
export async function openRecovery(
  code: string,
  accountId: string,
  sealed: string,
): Promise<Uint8Array> {
  return open(recoveryKey(code), context('exedra recovery v2', accountId), fromBase64Url(sealed))
}
