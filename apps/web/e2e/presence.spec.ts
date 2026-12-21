import { type Page, expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

test('online status and typing are shared only between people who both turn them on', async ({
  browser,
}) => {
  const aliceContext = await browser.newContext()
  const bobContext = await browser.newContext()
  const alice = await withPasskeys(aliceContext)
  const bob = await withPasskeys(bobContext)
  const frames: string[] = []
  alice.on('websocket', (ws) => ws.on('framesent', (f) => frames.push(String(f.payload))))

  await register(alice, 'Alice Adler')
  await register(bob, 'Bob Berg')
  await alice.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await alice.getByLabel('Name des Servers').fill('Lesekreis')
  await alice
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  const aliceWrites = alice.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(aliceWrites).toBeEnabled({ timeout: 60_000 })
  await alice.getByRole('button', { name: 'Einladen' }).click()
  const linkField = alice.getByRole('textbox', { name: 'Einladungslink' })
  await expect(linkField).toHaveValue(/#\/invite\//)
  const invite = await linkField.inputValue()
  await alice.getByRole('button', { name: 'Fertig' }).click()
  await bob.goto(invite)
  await bob.getByRole('button', { name: 'Server beitreten' }).click()
  const bobWrites = bob.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(bobWrites).toBeEnabled({ timeout: 60_000 })
  const channelId = alice.url().split('/').at(-1)!
  const server = alice.url().split('#')[1]!

  const share = async (page: Page, on: boolean, what = ['online', 'schreibe']) => {
    await page.goto(`/#/settings`)
    for (const label of what) {
      const box = page.getByLabel(new RegExp(`Zeigen, wann ich (${label})`))
      await box.setChecked(on)
      await expect(box).toBeChecked({ checked: on })
    }
    await page.goto(`/#${server}`)
  }
  const membersOf = (page: Page) => page.getByRole('complementary', { name: 'Mitglieder' })
  const stateOf = (page: Page, name: string) =>
    membersOf(page).getByRole('button', { name }).getByRole('img')
  const typingNote = (page: Page) => page.getByText('Alice Adler schreibt …')

  // Off at first: nobody sees anything.
  await aliceWrites.fill('Hallo')
  await bob.waitForTimeout(1_000)
  await expect(typingNote(bob)).toHaveCount(0)
  await expect(stateOf(alice, 'Bob Berg')).toHaveCount(0)
  await aliceWrites.fill('')

  // Alice alone does not see Bob, and Bob does not see her.
  await share(alice, true)
  await expect(aliceWrites).toBeEnabled()
  await expect(stateOf(alice, 'Bob Berg')).toHaveAttribute('aria-label', 'Offline')
  await expect(stateOf(alice, 'Alice Adler')).toHaveAttribute('aria-label', /^(Online|Abwesend)$/)
  await aliceWrites.fill('Hallo')
  await bob.waitForTimeout(1_000)
  await expect(typingNote(bob)).toHaveCount(0)
  await expect(stateOf(bob, 'Alice Adler')).toHaveCount(0)
  await aliceWrites.fill('')

  // Both share.
  await share(bob, true)
  await expect(bobWrites).toBeEnabled()
  await bobWrites.click()
  await expect(stateOf(alice, 'Bob Berg')).toHaveAttribute('aria-label', 'Online')
  await expect(stateOf(bob, 'Alice Adler')).toHaveAttribute('aria-label', /^(Online|Abwesend)$/)
  await aliceWrites.pressSequentially('Gleich')
  await expect(typingNote(bob)).toBeVisible()
  await aliceWrites.press('Enter')
  await expect(bob.getByRole('article').filter({ hasText: 'Gleich' })).toBeVisible()
  await expect(typingNote(bob)).toHaveCount(0)

  // The server only passes on where Alice types, sealed.
  const typing = frames.filter((f) => f.includes('"typing"') && f.includes('"data"'))
  expect(typing.length).toBeGreaterThan(0)
  for (const frame of typing) expect(frame).not.toContain(channelId)

  // Bob stops sharing his status, so he disappears for Alice and sees nobody any more.
  await share(bob, false, ['online'])
  await expect(stateOf(alice, 'Bob Berg')).toHaveAttribute('aria-label', 'Offline')
  await expect(stateOf(bob, 'Alice Adler')).toHaveCount(0)
  // He still sees when Alice types.
  await aliceWrites.fill('Noch etwas')
  await expect(typingNote(bob)).toBeVisible()

  // Closing the app takes Alice offline.
  await alice.close()
  await share(bob, true, ['online'])
  await expect(stateOf(bob, 'Alice Adler')).toHaveAttribute('aria-label', 'Offline')
  await aliceContext.close()
  await bobContext.close()
})
