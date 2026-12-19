import { type BrowserContext, type Page, expect, test } from '@playwright/test'

/** Gives the page a software passkey authenticator through the Chrome DevTools Protocol. */
async function withPasskeys(context: BrowserContext, hasPrf = true): Promise<Page> {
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

/** Records every request body sent to the API so the test can check what the server saw. */
function recordApiBodies(page: Page): string[] {
  const bodies: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/api/')) bodies.push(req.postData() ?? '')
  })
  return bodies
}

/**
 * Looks for the texts as they are and as base64url, at each of the three possible alignments.
 * Texts need about eight characters: shorter ones turn up in ciphertext by chance.
 */
function expectNoPlaintext(bodies: string[], texts: string[]): void {
  const needles = texts.flatMap((text) => [
    text,
    ...[0, 1, 2].map((shift) => {
      const bytes = Buffer.concat([Buffer.alloc(shift), Buffer.from(text)])
      // The first and last characters also depend on the neighbouring bytes.
      const end = Math.floor((bytes.length * 8) / 6)
      return bytes.toString('base64url').slice(shift === 0 ? 0 : shift + 1, end)
    }),
  ])
  for (const body of bodies) for (const needle of needles) expect(body).not.toContain(needle)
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
  const aliceBodies = recordApiBodies(alice)
  const bobBodies = recordApiBodies(bob)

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

  expect(aliceBodies.join('').length).toBeGreaterThan(1000)
  expect(bobBodies.join('').length).toBeGreaterThan(1000)
  expectNoPlaintext(
    [...aliceBodies, ...bobBodies],
    ['vertraulich', 'angekommen', 'Lesekreis', 'allgemeines', 'Alice Adler', 'Bob Berg'],
  )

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

test('a recovery code unlocks the account when the passkey has no PRF support', async ({
  browser,
}) => {
  const context = await browser.newContext()
  const page = await withPasskeys(context, false)
  const bodies = recordApiBodies(page)
  await register(page, 'Emil Ernst')
  await page.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await page.getByLabel('Name des Servers').fill('Tagebuch')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  const composer = page.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(composer).toBeEnabled()
  await composer.fill('Ein Eintrag von früher.')
  await composer.press('Enter')
  await expect(page.getByText('Ein Eintrag von früher.')).toBeVisible()

  const create = async (button: string) => {
    await page.getByRole('button', { name: button }).click()
    const dialog = page.getByRole('dialog')
    const parts = await dialog
      .getByRole('group', { name: 'Wiederherstellungscode' })
      .locator('span')
      .allTextContents()
    expect(parts).toHaveLength(8)
    return { code: parts.join('-'), dialog }
  }
  // The banner leads to the settings, and goes away once there is a code.
  await page.getByRole('link', { name: 'Wiederherstellungscode erstellen' }).click()
  const first = await create('Wiederherstellungscode erstellen')
  await first.dialog.getByRole('button', { name: 'Ich habe ihn gespeichert' }).click()
  await expect(page.getByText('Ein Wiederherstellungscode ist aktiv.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ausblenden' })).toBeHidden()

  // Cancelling keeps the current code valid.
  const cancelled = await create('Neuen Code erstellen')
  await cancelled.dialog.getByRole('button', { name: 'Abbrechen' }).click()

  await page.getByRole('button', { name: 'Abmelden' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Abmelden' }).click()
  await page.getByRole('button', { name: 'Mit Passkey anmelden' }).click()
  await expect(page.getByRole('heading', { name: 'Dieses Gerät entsperren' })).toBeVisible()

  const field = page.getByLabel('Wiederherstellungscode')
  const unlock = page.getByRole('button', { name: 'Mit Code entsperren' })
  await field.fill(cancelled.code)
  await unlock.click()
  await expect(page.getByRole('alert')).toContainText('nicht richtig')
  await field.fill(first.code.toLowerCase().replaceAll('-', ' '))
  await unlock.click()
  await page
    .getByRole('link', { name: /Tagebuch/ })
    .first()
    .click()
  await expect(page.getByText('Ein Eintrag von früher.')).toBeVisible({ timeout: 60_000 })

  expect(bodies.join('').length).toBeGreaterThan(1000)
  expectNoPlaintext(bodies, [
    first.code,
    first.code.replaceAll('-', ''),
    'Ein Eintrag von früher',
    'Tagebuch',
    'Emil Ernst',
  ])
  await context.close()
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
