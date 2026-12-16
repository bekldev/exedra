import { sha512 } from '@noble/hashes/sha2.js'
import { toBase64Url, utf8 } from '@exedra/protocol'
import { type GroupHandle, groupMembers } from './mls.ts'

const FINGERPRINT_VERSION = 0
const ITERATIONS = 5200

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

function sortedKeyMaterial(keys: Uint8Array[]): Uint8Array {
  const sorted = [...keys].sort((a, b) => {
    const len = Math.min(a.length, b.length)
    for (let i = 0; i < len; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
    return a.length - b.length
  })
  return concat(sorted)
}

/**
 * Signal's numeric fingerprint construction, applied to the sorted signature keys of all
 * devices of one user: 30 digits per user.
 */
function userDigits(userId: string, keys: Uint8Array[]): string {
  const material = sortedKeyMaterial(keys)
  let hash = sha512(concat([new Uint8Array([0, FINGERPRINT_VERSION]), material, utf8(userId)]))
  for (let i = 0; i < ITERATIONS; i++) hash = sha512(concat([hash, material]))
  let digits = ''
  for (let chunk = 0; chunk < 6; chunk++) {
    const o = chunk * 5
    const value =
      hash[o]! * 2 ** 32 +
      hash[o + 1]! * 2 ** 24 +
      hash[o + 2]! * 2 ** 16 +
      hash[o + 3]! * 2 ** 8 +
      hash[o + 4]!
    digits += String(value % 100000).padStart(5, '0')
  }
  return digits
}

export interface SafetyCode {
  /** Twelve groups of five digits. */
  groups: string[]
  /** Stable value that changes whenever any key covered by the code changes. */
  fingerprint: string
}

export function computeSafetyCode(
  a: { userId: string; keys: Uint8Array[] },
  b: { userId: string; keys: Uint8Array[] },
): SafetyCode {
  const [first, second] = a.userId < b.userId ? [a, b] : [b, a]
  const digits = userDigits(first.userId, first.keys) + userDigits(second.userId, second.keys)
  const groups: string[] = []
  for (let i = 0; i < 60; i += 5) groups.push(digits.slice(i, i + 5))
  const fingerprint = toBase64Url(
    sha512(
      concat([utf8(digits), sortedKeyMaterial(first.keys), sortedKeyMaterial(second.keys)]),
    ).subarray(0, 32),
  )
  return { groups, fingerprint }
}

/** Safety code between two users, based on the device keys present in a shared MLS group. */
export function safetyCodeFromGroup(
  group: GroupHandle,
  userA: string,
  userB: string,
): SafetyCode | null {
  const members = groupMembers(group)
  const keysOf = (userId: string) =>
    members.filter((m) => m.userId === userId).map((m) => m.signaturePublicKey)
  const a = keysOf(userA)
  const b = keysOf(userB)
  if (a.length === 0 || b.length === 0) return null
  return computeSafetyCode({ userId: userA, keys: a }, { userId: userB, keys: b })
}
