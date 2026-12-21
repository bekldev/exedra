import { type Page, expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

test('messages are found on the device, also far back, and stay unreadable elsewhere', async ({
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
  const write = async (page: Page, text: string, channel = 'allgemeines') => {
    const composer = page.getByRole('textbox', { name: `Nachricht an #${channel}` })
    await expect(composer).toBeEnabled({ timeout: 60_000 })
    await composer.fill(text)
    await composer.press('Enter')
    await expect(page.getByRole('article').last()).toContainText(text, { timeout: 15_000 })
  }
  await write(alice, 'Der Käsekuchen steht im Kühlschrank.')
  await write(alice, 'Ein Kuchen zum Löschen.')
  // Enough that the first messages are neither loaded nor next to the loaded ones.
  for (let i = 1; i <= 85; i++) await write(alice, `Zeile ${i}.`)

  await alice.getByRole('button', { name: 'Einladen' }).click()
  const linkField = alice.getByRole('textbox', { name: 'Einladungslink' })
  await expect(linkField).toHaveValue(/#\/invite\//)
  const invite = await linkField.inputValue()
  await alice.getByRole('button', { name: 'Fertig' }).click()
  await bob.goto(invite)
  await bob.getByRole('button', { name: 'Server beitreten' }).click()
  await expect(bob.getByText('Zeile 85.')).toBeVisible({ timeout: 60_000 })

  const panel = (page: Page) => page.getByRole('complementary', { name: 'Suche' })
  const hits = (page: Page) =>
    panel(page).getByRole('list', { name: 'Suchergebnisse' }).getByRole('button')
  await bob.getByRole('button', { name: 'Nachrichten durchsuchen' }).click()
  await panel(bob).getByLabel('Suchbegriff').fill('KUCHEN')
  await expect(hits(bob)).toHaveCount(2)
  await expect(panel(bob).getByRole('status')).toHaveText('2 Treffer')
  await panel(bob).getByLabel('Suchbegriff').fill('kasekuchen')
  await expect(hits(bob)).toHaveCount(1)
  await expect(hits(bob).locator('mark')).toHaveText('Käsekuchen')

  // The result leads to the message and back to the newest ones.
  await hits(bob).click()
  const target = bob.getByRole('article').filter({ hasText: 'Käsekuchen' })
  await expect(target).toBeFocused()
  await expect(target).toBeInViewport()
  await expect(bob.getByText('Zeile 85.')).toHaveCount(0)
  // What arrives now does not appear next to old messages.
  await write(alice, 'Kommt gerade an.')
  await bob.getByRole('button', { name: 'Neuere Nachrichten laden' }).click()
  await expect(bob.getByText('Zeile 60.')).toHaveCount(1)
  await expect(bob.getByText('Kommt gerade an.')).toHaveCount(0)
  await bob.getByRole('button', { name: 'Neuere Nachrichten laden' }).click()
  await expect(bob.getByText('Kommt gerade an.')).toHaveCount(1)
  await expect(bob.getByRole('button', { name: 'Neuere Nachrichten laden' })).toHaveCount(0)
  const numbers = await bob
    .getByRole('article')
    .evaluateAll((list) => list.map((el) => Number(el.id.split('-').at(-1))))
  expect(numbers).toEqual(Array.from({ length: 88 }, (_, i) => i + 1))

  // Jumping back and answering from there leads to the newest messages again.
  await bob.goto('/#/')
  await bob
    .getByRole('link', { name: /Lesekreis/ })
    .first()
    .click()
  await expect(bob.getByText('Kommt gerade an.')).toBeVisible()
  await hits(bob).click()
  await expect(target).toBeInViewport()
  await write(bob, 'Danke für den Hinweis.')
  await expect(bob.getByText('Danke für den Hinweis.')).toBeInViewport()
  await expect(target).toHaveCount(0)

  // New messages and other channels, narrowed down to a person.
  await alice.getByRole('button', { name: 'Kanal anlegen' }).first().click()
  await alice.getByRole('dialog').getByRole('textbox').fill('küche')
  await alice.getByRole('dialog').getByRole('button', { name: 'Kanal anlegen' }).click()
  await write(alice, 'Wer spült den Kuchenteller?', 'küche')
  await panel(bob).getByLabel('Suchbegriff').fill('kuchen')
  await expect(hits(bob)).toHaveCount(2)
  await panel(bob).getByLabel('Wo gesucht wird').selectOption({ label: 'Auf dem ganzen Server' })
  await expect(hits(bob)).toHaveCount(3)
  await expect(hits(bob).first()).toContainText('#küche')
  await panel(bob).getByLabel('Von wem').selectOption({ label: 'Bob Berg' })
  await expect(panel(bob).getByRole('status')).toHaveText('0 Treffer')
  await panel(bob).getByLabel('Von wem').selectOption({ label: 'Alice Adler' })
  await hits(bob).first().click()
  await expect(bob.getByRole('heading', { name: '# küche' })).toBeVisible()
  await expect(bob.getByRole('article').filter({ hasText: 'Kuchenteller' })).toBeFocused()
  await expect(hits(bob)).toHaveCount(3)

  // Everything the search keeps is encrypted.
  const plain = await bob.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('exedra')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    const all = (request: IDBRequest) =>
      new Promise<unknown[]>((resolve) => {
        request.onsuccess = () => resolve(request.result as unknown[])
      })
    const store = db.transaction('records').objectStore('records')
    const slots = (await all(store.getAllKeys())).map(String)
    const values = (await all(store.getAll())) as Uint8Array[]
    db.close()
    return {
      blocks: slots.filter((s) => s.startsWith('search:') && s.includes(':b:')).length,
      text: values.map((v) => new TextDecoder().decode(v)).join('\n'),
    }
  })
  expect(plain.blocks).toBeGreaterThan(0)
  for (const word of ['Kuchen', 'kuchen', 'Zeile']) expect(plain.text).not.toContain(word)

  // A message that is deleted while the device is away also disappears from its index.
  await bob.close()
  await alice.getByRole('button', { name: 'Nachrichten durchsuchen' }).click()
  await panel(alice).getByLabel('Suchbegriff').fill('zum löschen')
  await panel(alice).getByLabel('Wo gesucht wird').selectOption({ label: 'Auf dem ganzen Server' })
  await hits(alice).click()
  const doomed = alice.getByRole('article').filter({ hasText: 'Ein Kuchen zum Löschen.' })
  await expect(doomed).toBeFocused()
  await doomed.getByRole('button', { name: 'Löschen' }).click()
  await expect(panel(alice).getByRole('status')).toHaveText('0 Treffer')
  const again = await bobContext.newPage()
  await again.goto('/')
  await again
    .getByRole('link', { name: /Lesekreis/ })
    .first()
    .click()
  await again.getByRole('button', { name: 'Nachrichten durchsuchen' }).click()
  await panel(again).getByLabel('Suchbegriff').fill('kuchen')
  await expect(hits(again)).toHaveCount(1)
  await expect(hits(again)).toContainText('Käsekuchen')

  const sent = bodies.join('\n').toLowerCase()
  for (const word of ['kuchen', 'zum löschen']) expect(sent).not.toContain(word)
  await aliceContext.close()
  await bobContext.close()
})
