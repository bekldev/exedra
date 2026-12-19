import { describe, expect, it } from 'vitest'
import { SESSION_COOKIE, networkPrefix, readCookie, sessionCookie } from '../src/http.ts'
import { signToken, verifyToken } from '../src/tokens.ts'

const key = 'unit-test-signing-key-0123456789abcdefghijkl'

describe('signed tokens', () => {
  it('round-trips and rejects tampering, expiry and wrong purpose', async () => {
    const token = await signToken(key, { p: 'session', e: 2000, a: 'a', d: 'd', s: 's' })
    expect(await verifyToken(key, token, 'session', 1000)).toMatchObject({ a: 'a' })
    expect(await verifyToken(key, token, 'session', 3000)).toBeNull()
    expect(await verifyToken(key, token, 'login', 1000)).toBeNull()
    expect(await verifyToken(`${key}x`, token, 'session', 1000)).toBeNull()
    const [body, mac] = token.split('.')
    const forged = `${body!.slice(0, -2)}AA.${mac}`
    expect(await verifyToken(key, forged, 'session', 1000)).toBeNull()
  })

  it('refuses short signing keys', async () => {
    await expect(signToken('short', { p: 'session', e: 1 })).rejects.toThrow()
  })
})

describe('request helpers', () => {
  it('reduces addresses to their network prefix', () => {
    expect(networkPrefix('203.0.113.77')).toBe('203.0.113')
    expect(networkPrefix('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2')
    expect(networkPrefix(null)).toBe('unknown')
  })

  it('reads the session cookie and scopes it to account paths', () => {
    const req = new Request('https://x.test', {
      headers: { Cookie: 'a=1; __Secure-exedra_session=abc.def' },
    })
    expect(readCookie(req, SESSION_COOKIE)).toBe('abc.def')
    expect(sessionCookie('t', 60)).toContain('Path=/api/v2/account;')
  })
})
