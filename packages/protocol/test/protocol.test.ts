import { describe, expect, it } from 'vitest'
import {
  CommitRequest,
  DisplayName,
  decodePayload,
  encodePayload,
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
      added: [],
      removed: [],
    })
    expect(result.success).toBe(false)
  })
})

describe('application payload', () => {
  it('round-trips a text message', () => {
    const bytes = encodePayload({ v: 1, t: 'text', body: 'Hallo' })
    expect(decodePayload(bytes)).toEqual({ v: 1, t: 'text', body: 'Hallo' })
  })

  it('rejects unknown versions and types', () => {
    const bad = new TextEncoder().encode(JSON.stringify({ v: 2, t: 'text', body: 'x' }))
    expect(() => decodePayload(bad)).toThrow()
    const bad2 = new TextEncoder().encode(JSON.stringify({ v: 1, t: 'script', body: 'x' }))
    expect(() => decodePayload(bad2)).toThrow()
  })
})
