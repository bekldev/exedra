import { readFile } from 'node:fs/promises'
import { type Page, expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

const composer = (page: Page) => page.getByRole('textbox', { name: 'Nachricht an #allgemeines' })
const send = (page: Page) => page.getByRole('button', { name: 'Senden', exact: true })
const picker = (page: Page) => page.locator('input[type=file]')

/** A noisy photo, stored lying on its side and with EXIF data that names a place. */
async function photo(page: Page, width: number, height: number): Promise<Buffer> {
  const base64 = await page.evaluate(
    ([w, h]) => {
      const canvas = document.createElement('canvas')
      canvas.width = w!
      canvas.height = h!
      const ctx = canvas.getContext('2d')!
      const image = ctx.createImageData(w!, h!)
      for (let i = 0; i < image.data.length; i++) image.data[i] = Math.random() * 256
      ctx.putImageData(image, 0, 0)
      return canvas.toDataURL('image/jpeg', 0.9).split(',')[1]!
    },
    [width, height],
  )
  const jpeg = Buffer.from(base64, 'base64')
  const tiff = [
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
  ]
  const exif = Buffer.concat([
    Buffer.from('Exif\0\0', 'latin1'),
    Buffer.from(tiff),
    Buffer.from('PLACE-SECRET'),
  ])
  const head = Buffer.from([0xff, 0xe1, 0, exif.length + 2])
  return Buffer.concat([jpeg.subarray(0, 2), head, exif, jpeg.subarray(2)])
}

async function startServer(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await page.getByLabel('Name des Servers').fill('Atelier')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  await expect(composer(page)).toBeEnabled()
  await page.getByRole('button', { name: 'Einladen' }).click()
  const field = page.getByRole('textbox', { name: 'Einladungslink' })
  await expect(field).toHaveValue(/#\/invite\//)
  const invite = await field.inputValue()
  await page.keyboard.press('Escape')
  return invite
}

test.setTimeout(60_000)
test('people share pictures and files that the server cannot read', async ({ browser }) => {
  const contexts = [await browser.newContext(), await browser.newContext()]
  const alice = await withPasskeys(contexts[0]!)
  await register(alice, 'Alma Auer')
  const invite = await startServer(alice)
  const bob = await withPasskeys(contexts[1]!)
  await register(bob, 'Ben Brandt')
  await bob.goto(invite)
  await bob.getByRole('button', { name: 'Server beitreten' }).click()
  await expect(composer(bob)).toBeEnabled({ timeout: 60_000 })

  const uploads: Buffer[] = []
  alice.on('request', (r) => {
    if (r.url().includes('/files') || r.url().includes('/messages')) {
      const body = r.postDataBuffer()
      if (body) uploads.push(body)
    }
  })
  const image = await photo(alice, 1500, 1000)
  const notes = Buffer.from('Streng geheime Notizen. '.repeat(60_000))
  await picker(alice).setInputFiles([
    { name: 'Strand.jpg', mimeType: 'image/jpeg', buffer: image },
    { name: 'Notizen.html', mimeType: 'text/html', buffer: notes },
  ])
  const chosen = alice.getByRole('list', { name: 'Angehängte Dateien' })
  await expect(chosen).toContainText('Strand.jpg')
  await expect(chosen.locator('canvas').first()).toBeVisible()
  await expect(chosen.locator('canvas').last()).toBeHidden()
  await composer(alice).fill('Aus dem Urlaub')
  await send(alice).click()
  await expect(alice.getByRole('button', { name: 'Strand.jpg groß anzeigen' })).toBeVisible()
  await expect(alice.getByRole('list', { name: 'Angehängte Dateien' })).toBeHidden()

  // Bob sees the picture upright, in a small version first.
  await expect(bob.getByText('Aus dem Urlaub')).toBeVisible()
  const thumbnail = bob.getByRole('img', { name: 'Strand.jpg' })
  await expect(thumbnail).toBeVisible()
  const dimensions = (el: Element) => {
    const img = el as HTMLImageElement
    return [img.naturalWidth, img.naturalHeight]
  }
  await expect.poll(() => thumbnail.evaluate(dimensions)).toEqual([640, 960])
  await bob.getByRole('button', { name: 'Strand.jpg groß anzeigen' }).click()
  const large = bob.getByRole('dialog').getByRole('img', { name: 'Strand.jpg' })
  await expect.poll(() => large.evaluate(dimensions)).toEqual([1000, 1500])

  const save = async (button: string) => {
    const [download] = await Promise.all([
      bob.waitForEvent('download'),
      bob.getByRole('button', { name: button, exact: true }).click(),
    ])
    return { name: download.suggestedFilename(), data: await readFile(await download.path()) }
  }
  const savedImage = await save('Speichern')
  expect(savedImage.name).toBe('Strand.jpg')
  expect(savedImage.data.includes('PLACE-SECRET')).toBe(false)
  expect(savedImage.data.length).toBeGreaterThan(image.length - 200)
  await bob.keyboard.press('Escape')
  const savedNotes = await save('Notizen.html speichern')
  expect(savedNotes.name).toBe('Notizen.html')
  expect(savedNotes.data.equals(notes)).toBe(true)

  // Neither content nor names leave the device in the clear.
  expect(Buffer.concat(uploads).length).toBeGreaterThan(image.length + notes.length)
  for (const secret of ['Strand', 'Notizen', 'geheime', 'image/jpeg', 'PLACE-SECRET']) {
    expect(Buffer.concat(uploads).includes(secret)).toBe(false)
  }

  // Editing keeps the files, also when no text is left.
  await alice.getByRole('button', { name: 'Bearbeiten' }).click()
  await composer(alice).fill('')
  await alice.getByRole('button', { name: 'Speichern', exact: true }).click()
  await expect(bob.getByText('Aus dem Urlaub')).toBeHidden()
  await expect(thumbnail).toBeVisible()
  await bob.reload()
  await expect(thumbnail).toBeVisible({ timeout: 60_000 })

  // Deleting the message deletes the files on the server.
  const [chunk] = await Promise.all([
    bob.waitForRequest((r) => /\/files\/[^/]+\/0$/.test(r.url())),
    bob.reload(),
  ])
  const stored = () =>
    bob.request
      .get(chunk.url(), { headers: { Authorization: chunk.headers().authorization! } })
      .then((r) => r.status())
  expect(await stored()).toBe(200)
  await alice.getByRole('button', { name: 'Löschen', exact: true }).click()
  await expect(thumbnail).toBeHidden()
  expect(await stored()).toBe(404)

  for (const context of contexts) await context.close()
})

test('files can be pasted, dropped, removed and cancelled', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await withPasskeys(context)
  await register(page, 'Cleo Curth')
  await startServer(page)
  const chosen = page.getByRole('list', { name: 'Angehängte Dateien' })

  const transfer = (names: string[]) =>
    page.evaluateHandle((list) => {
      const data = new DataTransfer()
      for (const name of list) data.items.add(new File(['Inhalt'], name, { type: 'text/plain' }))
      return data
    }, names)
  const timeline = page.locator('.call')
  await timeline.dispatchEvent('dragover', { dataTransfer: await transfer(['a.txt']) })
  await expect(page.getByText('Dateien hier ablegen')).toBeVisible()
  await timeline.dispatchEvent('drop', { dataTransfer: await transfer(['a.txt', 'b.txt']) })
  await expect(page.getByText('Dateien hier ablegen')).toBeHidden()
  await composer(page).evaluate((el) => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(['Inhalt'], 'c.txt', { type: 'text/plain' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }))
  })
  await expect(chosen.getByRole('listitem')).toHaveCount(3)
  await page.getByRole('button', { name: 'b.txt entfernen' }).click()
  await send(page).click()
  await expect(page.getByRole('button', { name: 'a.txt speichern' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'c.txt speichern' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'b.txt speichern' })).toBeHidden()

  const big = (name: string, size: number) => ({
    name,
    mimeType: 'application/zip',
    buffer: Buffer.alloc(size, 1),
  })
  await picker(page).setInputFiles([big('riesig.zip', 25_000_001)])
  await expect(page.getByRole('alert')).toContainText('„riesig.zip“ ist zu groß')
  await expect(page.getByRole('alert')).toContainText('25 MB')

  // A cancelled upload stays in the composer and leaves nothing on the server.
  await context.route(/\/files\/[^/]+\/[1-9]\d*$/, async (route) => {
    await new Promise((r) => setTimeout(r, 400))
    await route.continue()
  })
  await picker(page).setInputFiles([big('archiv.zip', 8_000_000)])
  await send(page).click()
  await expect(page.getByText(/Wird verschlüsselt und gesendet … [1-9]/)).toBeVisible()
  const deleted = page.waitForResponse((r) => r.request().method() === 'DELETE')
  await page.getByRole('button', { name: 'Abbrechen' }).click()
  expect((await deleted).status()).toBe(200)
  await expect(chosen).toContainText('archiv.zip')
  await context.unroute(/\/files\/[^/]+\/[1-9]\d*$/)
  await send(page).click()
  await expect(page.getByRole('button', { name: 'archiv.zip speichern' })).toBeVisible()
  await context.close()
})
