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

test('two people create a server and write to each other with end-to-end encryption', async ({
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

  await alice.getByRole('button', { name: 'Einladen' }).click()
  const linkField = alice.getByRole('textbox', { name: 'Einladungslink' })
  await expect(linkField).toHaveValue(/#\/invite\//)
  const invite = await linkField.inputValue()
  await alice.getByRole('button', { name: 'Fertig' }).click()

  await bob.goto(invite)
  await expect(bob.getByRole('heading', { name: 'Lesekreis' })).toBeVisible()
  await bob.getByRole('button', { name: 'Server beitreten' }).click()
  await expect(bob.getByRole('heading', { name: '# allgemeines' })).toBeVisible()

  const aliceText = 'Guten Morgen, das ist eine vertrauliche Nachricht.'
  const aliceComposer = alice.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(aliceComposer).toBeEnabled()
  await aliceComposer.fill(aliceText)
  await aliceComposer.press('Enter')
  await expect(alice.getByText(aliceText)).toBeVisible()

  await expect(bob.getByText(aliceText)).toBeVisible({ timeout: 60_000 })

  const bobText = 'Danke, Nachricht ist angekommen.'
  const bobComposer = bob.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(bobComposer).toBeEnabled()
  await bobComposer.fill(bobText)
  await bobComposer.press('Enter')
  await expect(alice.getByText(bobText)).toBeVisible({ timeout: 60_000 })

  for (const body of [...aliceBodies, ...bobBodies]) {
    expect(body).not.toContain('vertrauliche')
    expect(body).not.toContain('angekommen')
  }

  await aliceContext.close()
  await bobContext.close()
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
