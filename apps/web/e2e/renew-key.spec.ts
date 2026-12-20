import { type BrowserContext, type Page, expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

async function createServer(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await page.getByLabel('Name des Servers').fill(name)
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  await expect(composer(page)).toBeEnabled()
}

const composer = (page: Page) => page.getByRole('textbox', { name: 'Nachricht an #allgemeines' })

async function write(page: Page, text: string): Promise<void> {
  await expect(composer(page)).toBeEnabled({ timeout: 60_000 })
  await composer(page).fill(text)
  await composer(page).press('Enter')
}

async function openServer(page: Page, name: string): Promise<void> {
  await page
    .getByRole('link', { name: new RegExp(name) })
    .first()
    .click()
}

/** Links a fresh browser to the account and returns its page. */
async function linkDevice(from: Page, context: BrowserContext): Promise<Page> {
  await from.goto('/#/settings')
  await from.getByRole('button', { name: 'Gerät per QR verknüpfen' }).click()
  await from.getByText('Stattdessen Link anzeigen').click()
  const field = from.getByRole('dialog').getByRole('textbox')
  await expect(field).toHaveValue(/#\/link\//)
  const link = await field.inputValue()
  await from.keyboard.press('Escape')
  const page = await withPasskeys(context)
  await page.goto(link)
  await page.getByRole('button', { name: 'Ja, dieses Gerät verknüpfen' }).click()
  await expect(page.getByRole('heading', { name: 'Deine Server und Gespräche' })).toBeVisible()
  return page
}

interface Account {
  deviceId: string
  devices: { id: string }[]
  keyEpoch: number
  keyStale: boolean
  deviceKey: string | null
}

const account = (page: Page) =>
  page.evaluate(async () => (await (await fetch('/api/v2/account')).json()) as Account)

/** Removes the only other device whose id is given. The list shows devices by age. */
async function removeDevice(page: Page, deviceId: string): Promise<void> {
  await page.goto('/#/settings')
  const { devices, deviceId: own } = await account(page)
  const others = devices.filter((d) => d.id !== own).map((d) => d.id)
  const buttons = page.getByRole('button', { name: 'Entfernen', exact: true })
  await expect(buttons).toHaveCount(others.length)
  await buttons.nth(others.indexOf(deviceId)).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Entfernen', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 60_000 })
}

test('removing a device renews the account key for all others', async ({ browser }) => {
  test.setTimeout(180_000)
  const contexts = await Promise.all([1, 2, 3, 4].map(() => browser.newContext()))
  const first = await withPasskeys(contexts[0]!)
  await register(first, 'Dora Dorn')
  await createServer(first, 'Archiv')
  await write(first, 'Vor dem Entfernen.')
  const second = await linkDevice(first, contexts[1]!)
  const third = await linkDevice(first, contexts[2]!)
  const fourth = await linkDevice(first, contexts[3]!)
  for (const page of [second, third, fourth]) {
    await openServer(page, 'Archiv')
    await expect(composer(page)).toBeEnabled({ timeout: 60_000 })
    await expect.poll(async () => (await account(page)).deviceKey).not.toBeNull()
  }
  // The fourth device is off while the key changes.
  await fourth.close()

  await removeDevice(first, (await account(second)).deviceId)
  expect(await account(first)).toMatchObject({ keyEpoch: 1, keyStale: false })
  await expect(second.getByRole('button', { name: 'Mit Passkey anmelden' })).toBeVisible()

  // The others go on without being asked for anything, with new content under new keys.
  await write(third, 'Vom dritten Gerät.')
  await first.goto('/#/')
  await openServer(first, 'Archiv')
  await expect(first.getByText('Vom dritten Gerät.')).toBeVisible({ timeout: 60_000 })
  await write(first, 'Nach dem Entfernen.')
  await expect(third.getByText('Nach dem Entfernen.')).toBeVisible({ timeout: 60_000 })

  const back = await contexts[3]!.newPage()
  await back.goto('/#/')
  await openServer(back, 'Archiv')
  await expect(back.getByText('Nach dem Entfernen.')).toBeVisible({ timeout: 60_000 })
  await write(back, 'Wieder da.')
  await expect(first.getByText('Wieder da.')).toBeVisible({ timeout: 60_000 })

  // The passkey opens the new key after signing out.
  await first.goto('/#/settings')
  await first.getByRole('button', { name: 'Abmelden' }).click()
  await first.getByRole('button', { name: 'Mit Passkey anmelden' }).click()
  await openServer(first, 'Archiv')
  await expect(first.getByText('Vor dem Entfernen.')).toBeVisible({ timeout: 60_000 })
  await write(first, 'Neu angemeldet.')
  await expect(third.getByText('Neu angemeldet.')).toBeVisible({ timeout: 60_000 })

  // When a device removes itself, one of the others renews the key on its own.
  const gone = (await account(back)).deviceId
  await back.goto('/#/settings')
  await back.getByRole('button', { name: 'Dieses Gerät entfernen' }).click()
  await expect(back.getByRole('button', { name: 'Mit Passkey anmelden' })).toBeVisible()
  await expect
    .poll(() => account(first), { timeout: 60_000 })
    .toMatchObject({ keyEpoch: 2, keyStale: false })
  expect((await account(first)).devices.map((d) => d.id)).not.toContain(gone)
  await write(first, 'Zu zweit.')
  await expect(third.getByText('Zu zweit.')).toBeVisible({ timeout: 60_000 })

  for (const context of contexts) await context.close()
})

test('a recovery code outlives the removal of other devices only', async ({ browser }) => {
  test.setTimeout(180_000)
  const contexts = await Promise.all([1, 2, 3].map(() => browser.newContext()))
  const first = await withPasskeys(contexts[0]!, false)
  await register(first, 'Emil Ernst')
  await createServer(first, 'Tagebuch')
  await write(first, 'Ein Eintrag von früher.')

  const createCode = async (page: Page) => {
    await page.goto('/#/settings')
    await page
      .getByRole('button', { name: /^(Wiederherstellungscode|Neuen Code) erstellen$/ })
      .click()
    const dialog = page.getByRole('dialog')
    const group = dialog.getByRole('group', { name: 'Wiederherstellungscode' })
    const parts = await group.locator('span').allTextContents()
    await dialog.getByRole('button', { name: 'Ich habe ihn gespeichert' }).click()
    await expect(page.getByText('Ein Wiederherstellungscode ist aktiv.')).toBeVisible()
    return parts.join('-')
  }
  const code = await createCode(first)
  const second = await linkDevice(first, contexts[1]!)
  await removeDevice(first, (await account(second)).deviceId)
  await expect(first.getByText('Ein Wiederherstellungscode ist aktiv.')).toBeVisible()

  await first.getByRole('button', { name: 'Abmelden' }).click()
  await first.getByRole('dialog').getByRole('button', { name: 'Abmelden' }).click()
  await first.getByRole('button', { name: 'Mit Passkey anmelden' }).click()
  await first.getByLabel('Wiederherstellungscode').fill(code)
  await first.getByRole('button', { name: 'Mit Code entsperren' }).click()
  await openServer(first, 'Tagebuch')
  await expect(first.getByText('Ein Eintrag von früher.')).toBeVisible({ timeout: 60_000 })

  // A code created on the removed device may have been kept there, so it ends with the device.
  const third = await linkDevice(first, contexts[2]!)
  await createCode(third)
  await expect(first.getByText('Ein Wiederherstellungscode ist aktiv.')).toBeVisible()
  await first.getByRole('button', { name: 'Entfernen', exact: true }).click()
  const dialog = first.getByRole('dialog')
  await expect(dialog).toContainText('Dein Wiederherstellungscode gilt danach nicht mehr')
  await dialog.getByRole('button', { name: 'Entfernen', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 60_000 })
  await expect(first.getByText('Ein Wiederherstellungscode ist aktiv.')).toBeHidden()
  await expect(first.getByText('Dein Konto hat neue Schlüssel bekommen')).toBeVisible()
  await createCode(first)
  await expect(first.getByText('Dein Konto hat neue Schlüssel bekommen')).toBeHidden()

  for (const context of contexts) await context.close()
})
