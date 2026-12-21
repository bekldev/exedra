import { describe, expect, it } from 'vitest'
import {
  CommitRequest,
  DisplayName,
  Emoji,
  KeyringRoot,
  MessageContent,
  decodeJson,
  encodeJson,
  fromBase64Url,
  randomId,
  toBase64Url,
  Id,
} from '../src/index.ts'

describe('base64url', () => {
  it('round-trips every length', () => {
    for (let len = 0; len < 70; len++) {
      const bytes = new Uint8Array(len)
      crypto.getRandomValues(bytes)
      expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes)
    }
  })

  it('rejects invalid characters', () => {
    expect(() => fromBase64Url('ab+c')).toThrow()
    expect(() => fromBase64Url('a')).toThrow()
  })

  it('creates random ids that pass the id schema', () => {
    const a = randomId()
    expect(Id.safeParse(a).success).toBe(true)
    expect(a).not.toEqual(randomId())
  })
})

describe('schemas', () => {
  it('trims display names and rejects control characters', () => {
    expect(DisplayName.parse('  Ada  ')).toBe('Ada')
    expect(DisplayName.safeParse('a\u0007b').success).toBe(false)
    expect(DisplayName.safeParse('').success).toBe(false)
    expect(DisplayName.safeParse('x'.repeat(65)).success).toBe(false)
  })

  it('rejects commits with non base64url data', () => {
    const result = CommitRequest.safeParse({
      generation: 0,
      epoch: 1,
      commit: 'not base64!',
      handover: 'AAAA',
      keyIndex: 0,
      added: [],
      removed: [],
    })
    expect(result.success).toBe(false)
  })
})

describe('client payloads', () => {
  it('round-trips a text message', () => {
    const content = { v: 2, t: 'text', body: 'Hallo', rev: 0 } as const
    expect(decodeJson(MessageContent, encodeJson(content))).toEqual(content)
  })

  it('rejects unknown versions and types', () => {
    const bad = encodeJson({ v: 1, t: 'text', body: 'x', rev: 0 })
    expect(() => decodeJson(MessageContent, bad)).toThrow()
    const bad2 = encodeJson({ v: 2, t: 'script', body: 'x', rev: 0 })
    expect(() => decodeJson(MessageContent, bad2)).toThrow()
  })

  it('accepts exactly one emoji as a reaction', () => {
    for (const ok of ['👍', '👍🏽', '❤️', '1️⃣', '🇩🇪', '👩‍👩‍👧‍👦', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '🏳️‍🌈', '✌🏿']) {
      expect(Emoji.safeParse(ok).success, ok).toBe(true)
    }
    for (const bad of ['', 'a', '1', '👍👍', '👍 ', 'ok👍', '🇩', '<b>', '\u200d']) {
      expect(Emoji.safeParse(bad).success, bad).toBe(false)
    }
  })

  it('requires a 32-byte seed in the keyring root', () => {
    const root = { v: 2, t: 'root', displayName: 'Ada', seed: 'short', verified: {} }
    expect(KeyringRoot.safeParse(root).success).toBe(false)
    expect(KeyringRoot.safeParse({ ...root, seed: 'A'.repeat(43) }).success).toBe(true)
  })
})
