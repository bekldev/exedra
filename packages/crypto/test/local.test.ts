import { describe, expect, it } from 'vitest'
import { utf8 } from '@exedra/protocol'
import {
  buildLinkUrl,
  createLinkSecret,
  createStorageKey,
  hashLinkSecret,
  linkControlCode,
  openRecord,
  parseLinkUrl,
  sealRecord,
} from '../src/index.ts'

describe('local storage encryption', () => {
  it('uses a key that cannot be exported', async () => {
    const key = await createStorageKey()
    expect(key.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow()
  })

  it('round-trips and binds records to their slot', async () => {
    const key = await createStorageKey()
    const sealed = await sealRecord(key, 'group:abc', utf8('state'))
    expect(new TextDecoder().decode(await openRecord(key, 'group:abc', sealed))).toBe('state')
    await expect(openRecord(key, 'group:xyz', sealed)).rejects.toThrow()
    const tampered = new Uint8Array(sealed)
    tampered[20]! ^= 1
    await expect(openRecord(key, 'group:abc', tampered)).rejects.toThrow()
  })
})

describe('device linking', () => {
  it('derives a stable control code and hash from the secret', async () => {
    const secret = createLinkSecret()
    expect(await linkControlCode(secret)).toMatch(/^\d{3} \d{3}$/)
    expect(await linkControlCode(secret)).toBe(await linkControlCode(secret))
    expect(await hashLinkSecret(secret)).not.toContain(secret)
  })

  it('parses its own link format', () => {
    const secret = createLinkSecret()
    const target = { userId: 'user_abcdefgh', linkId: 'abcdefghijkl', secret }
    const url = buildLinkUrl('https://example.test', target)
    expect(parseLinkUrl(url)).toEqual(target)
    expect(parseLinkUrl('https://example.test/#/link/x/y/z')).toBeNull()
  })
})
