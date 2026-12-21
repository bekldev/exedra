import { expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

test('messages show links, bold, italic and code', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await withPasskeys(context)
  await register(page, 'Frida Funk')
  await page.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await page.getByLabel('Name des Servers').fill('Werkstatt')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  const composer = page.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
  await expect(composer).toBeEnabled()

  const requests: string[] = []
  page.on('request', (r) => requests.push(r.url()))

  // Ctrl+B and Ctrl+I set the markers, and undo takes them back.
  await composer.pressSequentially('wichtig')
  await composer.press('ControlOrMeta+a')
  await composer.press('ControlOrMeta+b')
  await expect(composer).toHaveValue('**wichtig**')
  await composer.press('ControlOrMeta+i')
  await expect(composer).toHaveValue('***wichtig***')
  await composer.press('ControlOrMeta+i')
  await expect(composer).toHaveValue('**wichtig**')
  await composer.press('ControlOrMeta+z')
  await expect(composer).toHaveValue('***wichtig***')
  await composer.press('ControlOrMeta+y')
  await expect(composer).toHaveValue('**wichtig**')
  await composer.press('End')
  await composer.pressSequentially(' und *schräg* https://example.org/seite. <b>roh</b>')
  await composer.press('Enter')
  const message = page.getByRole('article').first()
  await expect(message.locator('strong')).toHaveText('wichtig')
  await expect(message.locator('em')).toHaveText('schräg')
  await expect(message).toContainText('<b>roh</b>')
  const link = message.getByRole('link')
  await expect(link).toHaveText('https://example.org/seite')
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')

  // Enter makes a new line in an open code block and sends once it is closed.
  await composer.pressSequentially('```js')
  await composer.press('Enter')
  await composer.pressSequentially('let a = **1**')
  await composer.press('Enter')
  await composer.pressSequentially('```')
  await composer.press('Enter')
  await expect(composer).toHaveValue('')
  await expect(page.getByRole('article').nth(1).locator('pre')).toHaveText('let a = **1**')

  // Editing shows the text as it was written.
  await message.getByRole('button', { name: 'Bearbeiten' }).click()
  await expect(composer).toHaveValue(/^\*\*wichtig\*\* und \*schräg\*/)

  // Everything comes from the server itself, so nothing is loaded from the linked page.
  const { origin } = new URL(page.url())
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.filter((url) => new URL(url).origin !== origin)).toEqual([])
  await context.close()
})
