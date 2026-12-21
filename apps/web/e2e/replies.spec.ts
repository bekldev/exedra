import { expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

test('people reply, react and mention each other without the server reading along', async ({
  browser,
}) => {
  const aliceContext = await browser.newContext()
  const bobContext = await browser.newContext()
  const alice = await withPasskeys(aliceContext)
  const bob = await withPasskeys(bobContext)
  const bodies: string[] = []
  for (const page of [alice, bob]) {
    page.on('request', (r) => bodies.push(decodeURIComponent(r.url()), r.postData() ?? ''))
  }

  await register(alice, 'Alice Adler')
  await register(bob, 'Bob Berg')
  await alice.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await alice.getByLabel('Name des Servers').fill('Lesekreis')
  await alice
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  const write = alice.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(write).toBeEnabled()

  // More than one page, so that Bob does not have the first message at once.
  await write.fill('Wer bringt Kuchen mit?')
  await write.press('Enter')
  await expect(write).toHaveValue('')
  for (let i = 1; i <= 52; i++) {
    await write.fill(`Zeile ${i}`)
    await write.press('Enter')
    await expect(alice.getByText(`Zeile ${i}`, { exact: true })).toBeVisible({ timeout: 15_000 })
  }
  const first = alice.getByRole('article').first()
  await first.getByRole('button', { name: 'Antworten' }).click()
  await expect(alice.getByText('Antwort an Alice Adler')).toBeVisible()
  await write.press('Escape')
  await expect(alice.getByText('Antwort an Alice Adler')).toBeHidden()
  await first.getByRole('button', { name: 'Antworten' }).click()
  await write.fill('Hat sich erledigt.')
  await write.press('Enter')
  await expect(alice.getByText('Antwort an Alice Adler')).toBeHidden()

  await alice.getByRole('button', { name: 'Einladen' }).click()
  const linkField = alice.getByRole('textbox', { name: 'Einladungslink' })
  await expect(linkField).toHaveValue(/#\/invite\//)
  const invite = await linkField.inputValue()
  await alice.getByRole('button', { name: 'Fertig' }).click()
  await bob.goto(invite)
  await bob.getByRole('button', { name: 'Server beitreten' }).click()

  // The quote shows the original although it is not in the loaded history, and leads there.
  const quote = bob.getByRole('button', {
    name: 'Antwort auf Alice Adler: Wer bringt Kuchen mit?',
  })
  await expect(quote).toBeVisible({ timeout: 60_000 })
  await expect(bob.getByRole('article').first()).not.toContainText('Kuchen')
  await quote.click()
  await expect(bob.getByRole('article').first()).toContainText('Wer bringt Kuchen mit?')
  await expect(bob.getByRole('article').first()).toBeFocused()
  await expect(bob.getByRole('article').first()).toBeInViewport()

  // Reactions reach both sides, add up and can be taken back.
  const last = (page: typeof alice) =>
    page.getByRole('article').filter({ hasText: 'Hat sich erledigt.' })
  await last(bob).getByRole('button', { name: 'Reagieren' }).click()
  await bob.getByRole('dialog').getByRole('button', { name: '🎉' }).click()
  await expect(bob.getByRole('dialog')).toBeHidden()
  const party = last(alice).getByRole('button', { name: '🎉 von Bob Berg' })
  await expect(party).toHaveText('🎉 1')
  await expect(party).toHaveAttribute('aria-pressed', 'false')
  await party.click()
  await expect(last(bob).getByRole('button', { name: '🎉 von Bob Berg, Alice Adler' })).toHaveText(
    '🎉 2',
  )
  await last(alice).getByRole('button', { name: 'Reagieren' }).click()
  const picker = alice.getByRole('dialog')
  await picker.getByLabel('Anderes Emoji').fill('Hallo')
  await picker.getByRole('button', { name: 'Hinzufügen' }).click()
  await expect(picker).toContainText('Bitte gib genau ein Emoji ein.')
  await picker.getByLabel('Anderes Emoji').fill('🦔')
  await picker.getByRole('button', { name: 'Hinzufügen' }).click()
  await expect(last(bob).getByRole('button', { name: '🦔 von Alice Adler' })).toBeVisible()
  await last(bob).getByRole('button', { name: /^🎉/ }).click()
  await expect(last(alice).getByRole('button', { name: '🎉 von Alice Adler' })).toHaveText('🎉 1')

  // The composer grows for the answer without covering the newest message.
  await last(alice).getByRole('button', { name: 'Antworten' }).click()
  await expect(alice.getByText('Antwort an Alice Adler')).toBeVisible()
  await expect(last(alice)).toBeInViewport({ ratio: 1 })
  await write.press('Escape')

  // Alice looks elsewhere while Bob mentions her.
  await alice.goto('/#/settings')
  await alice.goto('/#/')
  const reply = bob.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await reply.pressSequentially('Danke @ad')
  const option = bob.getByRole('option', { name: 'Alice Adler' })
  await expect(option).toBeVisible()
  // Closed suggestions stay closed until another mention begins.
  await reply.press('Escape')
  await reply.pressSequentially('l')
  await expect(option).toBeHidden()
  for (let i = 0; i < 4; i++) await reply.press('Backspace')
  await reply.pressSequentially('@ad')
  await expect(option).toBeVisible()
  await reply.press('Enter')
  await expect(reply).toHaveValue('Danke @Alice Adler ')
  await reply.pressSequentially('und bis bald')
  await reply.press('Enter')
  const thanks = bob.getByRole('article').filter({ hasText: 'und bis bald' })
  await expect(thanks.locator('.mention')).toHaveText('@Alice Adler')
  await alice
    .getByRole('link', { name: /Lesekreis/ })
    .first()
    .click()
  const mentioned = alice.getByRole('article').filter({ hasText: 'und bis bald' })
  await expect(mentioned).toHaveClass(/for-me/)
  await expect(mentioned.locator('.mention.me')).toHaveText('@Alice Adler')

  // Editing shows the name as text and keeps the mention.
  await thanks.getByRole('button', { name: 'Bearbeiten' }).click()
  await expect(reply).toHaveValue('Danke @Alice Adler und bis bald')
  await reply.press('End')
  await reply.pressSequentially(' dann')
  await reply.press('Enter')
  await expect(mentioned).toContainText('@Alice Adler und bis bald dann')
  await expect(mentioned.locator('.mention.me')).toBeVisible()

  // A deleted original leaves no text behind in the answers.
  await quote.click()
  await alice.getByRole('button', { name: /^Antwort auf/ }).click()
  await expect(first).toContainText('Wer bringt Kuchen mit?')
  await first.getByRole('button', { name: 'Löschen' }).click()
  for (const page of [alice, bob]) {
    await expect(last(page)).toContainText('Die ursprüngliche Nachricht wurde gelöscht.')
  }

  const sent = bodies.join('\n')
  expect(sent.length).toBeGreaterThan(1000)
  for (const secret of ['Kuchen', 'Alice Adler', '🎉', '🦔']) expect(sent).not.toContain(secret)
  await aliceContext.close()
  await bobContext.close()
})
