import { describe, expect, it } from 'vitest'
import { fromBase64Url, fromUtf8, randomId, toBase64Url, utf8 } from '@exedra/protocol'
import {
  encryptPayload,
  isPushEndpoint,
  openPushAddress,
  pushPublicKey,
  sealPushAddress,
  vapidHeader,
} from '../src/index.ts'

const secret = 'test-signing-key-0123456789abcdefghijklmnopqrstuvwxyz'
type Bytes = Uint8Array<ArrayBuffer>

describe('web push', () => {
  it('encrypts payloads as in the example of RFC 8291', async () => {
    const publicKey =
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'
    const point = fromBase64Url(publicKey)
    const curve = { name: 'ECDH', namedCurve: 'P-256' }
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(point.slice(1, 33)),
      y: toBase64Url(point.slice(33)),
    }
    const body = await encryptPayload(
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      utf8('When I grow up, I want to be a watermelon'),
      fromBase64Url('DGv6ra1nlYgDCS1FRnbzlw'),
      {
        publicKey: await crypto.subtle.importKey('jwk', jwk, curve, true, []),
        privateKey: await crypto.subtle.importKey(
          'jwk',
          { ...jwk, d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' },
          curve,
          false,
          ['deriveBits'],
        ),
      },
    )
    expect(toBase64Url(body)).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })

  it('signs requests with a stable key that browsers can check', async () => {
    const key = await pushPublicKey(secret)
    expect(await pushPublicKey(secret)).toBe(key)
    expect(await pushPublicKey(`${secret}x`)).not.toBe(key)
    const header = await vapidHeader(secret, 'https://push.example', 'https://chat.example', 1000)
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!
    expect(k).toBe(key)
    const [head, claims, signature] = jwt!.split('.') as [string, string, string]
    expect(JSON.parse(fromUtf8(fromBase64Url(claims)))).toEqual({
      aud: 'https://push.example',
      exp: 43_201,
      sub: 'https://chat.example',
    })
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
    const raw = fromBase64Url(key) as Bytes
    const publicKey = await crypto.subtle.importKey('raw', raw, algorithm, false, ['verify'])
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      fromBase64Url(signature) as Bytes,
      utf8(`${head}.${claims}`) as Bytes,
    )
    expect(ok).toBe(true)
  })

  it('seals the same address differently for every space', async () => {
    const address = {
      endpoint: `https://fcm.googleapis.com/fcm/send/${randomId()}`,
      p256dh: 'key',
      auth: 'secret',
      origin: 'https://chat.example',
    }
    const a = await sealPushAddress(secret, 'space-a:device', address)
    const b = await sealPushAddress(secret, 'space-b:device', { ...address, endpoint: 'short' })
    expect(a).not.toBe(await sealPushAddress(secret, 'space-a:device', address))
    expect(a.length).toBe(b.length)
    expect(await openPushAddress(secret, 'space-a:device', a)).toEqual(address)
    await expect(openPushAddress(secret, 'space-b:device', a)).rejects.toThrow()
    await expect(openPushAddress(`${secret}x`, 'space-a:device', a)).rejects.toThrow()
  })

  it('only accepts endpoints of known push services', () => {
    const hosts = ['fcm.googleapis.com', '.push.apple.com']
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/x', hosts)).toBe(true)
    expect(isPushEndpoint('https://web.push.apple.com/x', hosts)).toBe(true)
    expect(isPushEndpoint('https://push.apple.com.evil.example/x', hosts)).toBe(false)
    expect(isPushEndpoint('https://user@fcm.googleapis.com/x', hosts)).toBe(false)
    expect(isPushEndpoint('http://fcm.googleapis.com/x', hosts)).toBe(false)
    expect(isPushEndpoint('nonsense', hosts)).toBe(false)
  })
})
