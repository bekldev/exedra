import { type BrowserContext, type Page, expect, test } from '@playwright/test'

/** Gives the page a software passkey authenticator through the Chrome DevTools Protocol. */
async function withPasskeys(context: BrowserContext): Promise<Page> {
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
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  })
  return page
}

/** Records every request body sent to the API so the test can check what the server saw. */
function recordApiBodies(page: Page): string[] {
  const bodies: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/api/')) bodies.push(req.postData() ?? '')
  })
  return bodies
}

async function register(page: Page, name: string): Promise<void> {
  await page.goto('/')
  await page.getByLabel('Anzeigename').fill(name)
  await page.getByRole('button', { name: 'Konto mit Passkey anlegen' }).click()
  await expect(page.getByRole('heading', { name: 'Deine Server und Gespräche' })).toBeVisible()
}

test('two people share a server, its history and a direct message without the server reading along', async ({
  browser,
}) => {
  const aliceContext = await browser.newContext()
  const bobContext = await browser.newContext()
  const alice = await withPasskeys(aliceContext)
  const bob = await withPasskeys(bobContext)
  const bodies = [...recordApiBodies(alice), ...recordApiBodies(bob)]

  await register(alice, 'Alice Adler')
  await register(bob, 'Bob Berg')

  await alice.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await alice.getByLabel('Name des Servers').fill('Lesekreis')
  await alice
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  await expect(alice.getByRole('heading', { name: '# allgemeines' })).toBeVisible()

  // Written before Bob joins: new members still see it.
  const earlyText = 'Willkommen im vertraulichen Lesekreis.'
  const aliceComposer = alice.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(aliceComposer).toBeEnabled()
  await aliceComposer.fill(earlyText)
  await aliceComposer.press('Enter')
  await expect(alice.getByText(earlyText)).toBeVisible()

  await alice.getByRole('button', { name: 'Einladen' }).click()
  const linkField = alice.getByRole('textbox', { name: 'Einladungslink' })
  await expect(linkField).toHaveValue(/#\/invite\//)
  const invite = await linkField.inputValue()
  await alice.getByRole('button', { name: 'Fertig' }).click()

  await bob.goto(invite)
  await expect(bob.getByRole('heading', { name: 'Lesekreis' })).toBeVisible()
  await bob.getByRole('button', { name: 'Server beitreten' }).click()
  await expect(bob.getByRole('heading', { name: '# allgemeines' })).toBeVisible({
    timeout: 60_000,
  })
  await expect(bob.getByText(earlyText)).toBeVisible({ timeout: 60_000 })

  const aliceText = 'Guten Morgen, das ist eine vertrauliche Nachricht.'
  await aliceComposer.fill(aliceText)
  await aliceComposer.press('Enter')
  await expect(bob.getByText(aliceText)).toBeVisible({ timeout: 60_000 })

  const bobText = 'Danke, Nachricht ist angekommen.'
  const bobComposer = bob.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(bobComposer).toBeEnabled()
  await bobComposer.fill(bobText)
  await bobComposer.press('Enter')
  await expect(alice.getByText(bobText)).toBeVisible({ timeout: 60_000 })

  // A direct message travels through the encrypted mailbox of the shared server.
  const members = bob.getByRole('complementary', { name: 'Mitglieder' })
  await members.getByRole('button', { name: /Alice Adler/ }).click()
  await members.getByRole('button', { name: 'Nachricht senden' }).click()
  await expect(bob.getByRole('heading', { name: 'Alice Adler', level: 1 })).toBeVisible({
    timeout: 60_000,
  })
  await alice.goto('/#/')
  await alice
    .getByRole('link', { name: /Bob Berg/ })
    .first()
    .click({ timeout: 60_000 })
  const dmText = 'Unter vier Augen: vertraulich.'
  const aliceDm = alice.getByRole('textbox', { name: 'Nachricht an Bob Berg' })
  await expect(aliceDm).toBeEnabled({ timeout: 60_000 })
  await aliceDm.fill(dmText)
  await aliceDm.press('Enter')
  await expect(bob.getByText(dmText)).toBeVisible({ timeout: 60_000 })

  for (const body of bodies) {
    for (const secret of [
      'vertraulich',
      'angekommen',
      'Lesekreis',
      'allgemeines',
      'Alice',
      'Bob',
    ]) {
      expect(body).not.toContain(secret)
    }
  }

  await aliceContext.close()
  await bobContext.close()
})

test('a newly linked device and a fresh sign-in both see the whole history', async ({
  browser,
}) => {
  const firstContext = await browser.newContext()
  const first = await withPasskeys(firstContext)
  await register(first, 'Dora Dorn')
  await first.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await first.getByLabel('Name des Servers').fill('Archiv')
  await first
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  const composer = first.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(composer).toBeEnabled()
  await composer.fill('Eine Nachricht von früher.')
  await composer.press('Enter')
  await expect(first.getByText('Eine Nachricht von früher.')).toBeVisible()

  await first.goto('/#/settings')
  await first.getByRole('button', { name: 'Gerät per QR verknüpfen' }).click()
  await first.getByText('Stattdessen Link anzeigen').click()
  const linkField = first.getByRole('dialog').getByRole('textbox')
  await expect(linkField).toHaveValue(/#\/link\//)
  const link = await linkField.inputValue()

  const secondContext = await browser.newContext()
  const second = await withPasskeys(secondContext)
  await second.goto(link)
  await second.getByRole('button', { name: 'Ja, dieses Gerät verknüpfen' }).click()
  await expect(second.getByRole('heading', { name: 'Deine Server und Gespräche' })).toBeVisible()
  await second
    .getByRole('link', { name: /Archiv/ })
    .first()
    .click()
  await expect(second.getByText('Eine Nachricht von früher.')).toBeVisible({ timeout: 60_000 })

  // The new device writes right away, and the first one reads it.
  const secondComposer = second.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(secondComposer).toBeEnabled({ timeout: 60_000 })
  await secondComposer.fill('Vom neuen Gerät.')
  await secondComposer.press('Enter')
  await first.goto('/#/')
  await first
    .getByRole('link', { name: /Archiv/ })
    .first()
    .click()
  await expect(first.getByText('Vom neuen Gerät.')).toBeVisible({ timeout: 60_000 })

  // Signing out wipes the local data; the passkey brings the account key and history back.
  await first.goto('/#/settings')
  await first.getByRole('button', { name: 'Abmelden' }).click()
  await first.getByRole('button', { name: 'Mit Passkey anmelden' }).click()
  await first
    .getByRole('link', { name: /Archiv/ })
    .first()
    .click()
  await expect(first.getByText('Eine Nachricht von früher.')).toBeVisible({ timeout: 60_000 })
  await expect(first.getByText('Vom neuen Gerät.')).toBeVisible()
  const again = first.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(again).toBeEnabled({ timeout: 60_000 })
  await again.fill('Wieder angemeldet.')
  await again.press('Enter')
  await expect(second.getByText('Wieder angemeldet.')).toBeVisible({ timeout: 60_000 })

  await firstContext.close()
  await secondContext.close()
})

test('opening a voice channel shows the call screen', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await withPasskeys(context)
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))

  await register(page, 'Carla Clausen')
  await page.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await page.getByLabel('Name des Servers').fill('Werkstatt')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: '# allgemeines' })).toBeVisible()

  await page.getByRole('button', { name: 'Kanal anlegen' }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Sprache und Video' }).click()
  await dialog.getByLabel('Name des Kanals').fill('Sprechzimmer')
  await dialog.getByRole('button', { name: 'Kanal anlegen', exact: true }).click()

  await page.getByRole('link', { name: 'Sprechzimmer' }).click()
  await expect(page.getByRole('heading', { name: 'Sprechzimmer', level: 1 })).toBeVisible()
  await expect(page.getByText('Noch niemand ist in diesem Kanal.')).toBeVisible()
  expect(errors).toEqual([])

  await context.close()
})
