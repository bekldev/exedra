import { type BrowserContext, type Page, expect } from '@playwright/test'

/** Gives the page a software passkey authenticator through the Chrome DevTools Protocol. */
export async function withPasskeys(context: BrowserContext, hasPrf = true): Promise<Page> {
  // Every device gets its own network, or the tests would share one anonymous rate limit.
  const part = () => Math.floor(Math.random() * 254) + 1
  await context.setExtraHTTPHeaders({ 'CF-Connecting-IP': `10.${part()}.${part()}.${part()}` })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf,
      automaticPresenceSimulation: true,
    },
  })
  return page
}

export async function register(page: Page, name: string): Promise<void> {
  await page.goto('/')
  await page.getByLabel('Anzeigename').fill(name)
  await page.getByRole('button', { name: 'Konto mit Passkey anlegen' }).click()
  await expect(page.getByRole('heading', { name: 'Deine Server und Gespräche' })).toBeVisible()
}
