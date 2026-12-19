import { describe, expect, it } from 'vitest'
import {
  createAccountKey,
  createRecoveryCode,
  isRecoveryCode,
  openRecovery,
  sealRecovery,
} from '../src/index.ts'

describe('recovery code', () => {
  it('is readable, unique and unlocks the account key', async () => {
    const accountKey = createAccountKey()
    const codes = Array.from({ length: 200 }, createRecoveryCode)
    expect(new Set(codes).size).toBe(200)
    for (const code of codes) {
      expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/)
    }
    const sealed = await sealRecovery(codes[0]!, 'account_0001', accountKey)
    expect(await openRecovery(codes[0]!, 'account_0001', sealed)).toEqual(accountKey)
    await expect(openRecovery(codes[1]!, 'account_0001', sealed)).rejects.toThrow()
    await expect(openRecovery(codes[0]!, 'account_0002', sealed)).rejects.toThrow()
  })

  it('accepts a code typed by hand', async () => {
    const accountKey = createAccountKey()
    const code = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'
    const sealed = await sealRecovery(code, 'account_0001', accountKey)
    const typed = ' ol23 4567 89ab cdef ghjk mnpq rstv wxyz\n'
    expect(isRecoveryCode(typed)).toBe(true)
    expect(await openRecovery(typed, 'account_0001', sealed)).toEqual(accountKey)
  })

  it('uses every character of the code', async () => {
    const code = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'
    const sealed = await sealRecovery(code, 'account_0001', createAccountKey())
    for (let i = 0; i < code.length; i++) {
      if (code[i] === '-') continue
      const wrong = code.slice(0, i) + (code[i] === '7' ? '8' : '7') + code.slice(i + 1)
      await expect(openRecovery(wrong, 'account_0001', sealed)).rejects.toThrow()
    }
  })

  it('rejects text that is not a code', () => {
    for (const text of ['', '1234', 'U123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ', '0'.repeat(33)]) {
      expect(isRecoveryCode(text)).toBe(false)
    }
  })
})
