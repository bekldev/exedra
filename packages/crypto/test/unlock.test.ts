import { describe, expect, it } from 'vitest'
import { fromBase64Url, toBase64Url } from '@exedra/protocol'
import {
  createAccountKey,
  isLegacyCopy,
  openAccountKey,
  passkeySecret,
  randomBytes,
  recoverySecret,
  sealAccountKey,
  unlockKeys,
  wrapAccountKey,
} from '../src/index.ts'

describe('unlocking the account key', () => {
  it('opens a renewed key with the same secret, but not with what the keyring holds', async () => {
    const secret = randomBytes(32)
    const keys = await unlockKeys(secret)
    expect(await unlockKeys(secret)).toEqual(keys)
    const accountKey = createAccountKey()
    const address = { name: 'device:abcdefgh', epoch: 3 }
    const copy = await sealAccountKey(keys, address, accountKey)
    expect(await openAccountKey(secret, address, copy)).toEqual(accountKey)

    await expect(openAccountKey(randomBytes(32), address, copy)).rejects.toThrow()
    await expect(openAccountKey(fromBase64Url(keys.auth), address, copy)).rejects.toThrow()
    await expect(openAccountKey(secret, { ...address, epoch: 2 }, copy)).rejects.toThrow()
    await expect(openAccountKey(secret, { ...address, name: 'recovery' }, copy)).rejects.toThrow()
  })

  it('rejects an account key from someone who cannot read the keyring', async () => {
    const secret = randomBytes(32)
    const { pub } = await unlockKeys(secret)
    const address = { name: 'recovery', epoch: 0 }
    // The server may learn the public key, but not the symmetric one.
    const forged = { pub, auth: toBase64Url(randomBytes(32)) }
    const copy = await sealAccountKey(forged, address, createAccountKey())
    await expect(openAccountKey(secret, address, copy)).rejects.toThrow()
  })

  it('derives separate secrets and recognises the previous format', async () => {
    const code = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'
    expect(recoverySecret(code.toLowerCase())).toEqual(recoverySecret(code))
    const prf = randomBytes(32)
    expect(passkeySecret(prf)).not.toEqual(prf)
    const address = { name: 'passkey:abc', epoch: 0 }
    const keys = await unlockKeys(passkeySecret(prf))
    expect(isLegacyCopy(await wrapAccountKey(prf, createAccountKey(), 'abc'))).toBe(true)
    expect(isLegacyCopy(await sealAccountKey(keys, address, createAccountKey()))).toBe(false)
  })
})
