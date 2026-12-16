import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('has every interface text in German and English', () => {
  const script = fileURLToPath(new URL('../scripts/check-i18n.mjs', import.meta.url))
  expect(() => execFileSync(process.execPath, [script], { stdio: 'pipe' })).not.toThrow()
})
