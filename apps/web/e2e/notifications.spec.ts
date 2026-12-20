import { expect, test } from '@playwright/test'
import { register, withPasskeys } from './helpers.ts'

/** The parts of the service worker's global scope this test uses; the DOM types lack them. */
interface WorkerScope {
  registration: ServiceWorkerRegistration
  NotificationEvent: new (type: string, init: { notification: Notification }) => Event
  dispatchEvent(event: Event): boolean
}

// The default headless shell cannot show notifications; the full browser can.
test.use({ channel: 'chromium' })

test('notifications are on after the first click and lead to the right channel', async ({
  browser,
}) => {
  const context = await browser.newContext()
  await context.grantPermissions(['notifications'])
  // A test browser has no push service. The app sees a browser that has not been asked yet and
  // then gets a subscription; showing notifications stays real.
  await context.addInitScript(() => {
    const asked = () => sessionStorage.getItem('test.asked') === '1'
    Object.defineProperty(Notification, 'permission', {
      get: () => (asked() ? 'granted' : 'default'),
    })
    Notification.requestPermission = async () => {
      if (!navigator.userActivation.isActive) return 'default'
      sessionStorage.setItem('test.asked', '1')
      return 'granted'
    }
    let current: PushSubscription | null = null
    PushManager.prototype.getSubscription = async () => current
    PushManager.prototype.subscribe = async (options) => {
      const key = options?.applicationServerKey as Uint8Array<ArrayBuffer>
      current = {
        endpoint: 'https://updates.push.services.mozilla.com/test-endpoint',
        options: { applicationServerKey: key.slice().buffer, userVisibleOnly: true },
        getKey: (name: string) => new Uint8Array(name === 'auth' ? 16 : 65).buffer,
        unsubscribe: async () => {
          current = null
          return true
        },
      } as unknown as PushSubscription
      return current
    }
  })
  const addresses: { method: string; body: unknown; cookie: string | undefined }[] = []
  // Kept away from the server, which would otherwise call the real push service.
  await context.route(/\/api\/v2\/s\/[^/]+\/push$/, async (route) => {
    const request = route.request()
    const body: unknown = request.postDataJSON()
    addresses.push({ method: request.method(), body, cookie: (await request.allHeaders()).cookie })
    await route.fulfill({ json: { ok: true } })
  })

  const page = await withPasskeys(context)
  await register(page, 'Clara Cramer')
  const prompt = page.getByText('Dein Browser fragt dafür einmal um Erlaubnis')
  await expect(prompt).toBeVisible()
  await page.getByRole('button', { name: 'Neuen Server gründen' }).first().click()
  await expect(prompt).toBeHidden()
  await page.getByLabel('Name des Servers').fill('Lesekreis')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Server gründen', exact: true })
    .click()
  await expect(page.getByRole('heading', { name: '# allgemeines' })).toBeVisible()

  // The new server learns the address, without the account cookie.
  await expect.poll(() => addresses.length).toBeGreaterThan(0)
  expect(addresses[0]).toMatchObject({
    method: 'PUT',
    body: { endpoint: 'https://updates.push.services.mozilla.com/test-endpoint' },
    cookie: undefined,
  })

  await page.getByRole('button', { name: 'Benachrichtigungen stummschalten' }).click()
  await page.getByRole('button', { name: 'Stummschaltung der Benachrichtigungen' }).click()
  await expect(page.getByRole('button', { name: 'Benachrichtigungen stummschalten' })).toBeVisible()

  const [, spaceId, channelId] = /#\/g\/([^/]+)\/([^/]+)/.exec(page.url())!
  await page.goto('/#/settings')
  await expect(page.getByText('Benachrichtigungen sind eingeschaltet.')).toBeVisible()

  // A real push event reaches the service worker, which shows a neutral notification.
  const cdp = await context.newCDPSession(page)
  const registrationId = new Promise<string>((resolve) =>
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      if (registrations[0]) resolve(registrations[0].registrationId)
    }),
  )
  await cdp.send('ServiceWorker.enable')
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin: new URL(page.url()).origin,
    registrationId: await registrationId,
    data: JSON.stringify({ v: 2, type: 'message', kind: 'guild', spaceId, channelId }),
  })
  const worker = context.serviceWorkers()[0]!
  const shown = () =>
    worker.evaluate(async () => {
      const scope = globalThis as unknown as WorkerScope
      const list = await scope.registration.getNotifications()
      return list.map((n) => ({ title: n.title, body: n.body, tag: n.tag }))
    })
  await expect.poll(shown).toEqual([{ title: 'Exedra', body: 'Neue Nachricht', tag: channelId }])

  await worker.evaluate(async () => {
    const scope = globalThis as unknown as WorkerScope
    const [notification] = await scope.registration.getNotifications()
    scope.dispatchEvent(
      new scope.NotificationEvent('notificationclick', { notification: notification! }),
    )
  })
  await expect(page.getByRole('heading', { name: '# allgemeines' })).toBeVisible()
  expect(page.url()).toContain(`#/g/${spaceId}/${channelId}`)
  await expect.poll(shown).toEqual([])

  await page.goto('/#/settings')
  await page.getByRole('button', { name: 'Benachrichtigungen ausschalten' }).click()
  await expect(page.getByText('Benachrichtigungen sind ausgeschaltet.')).toBeVisible()
  await expect.poll(() => addresses.at(-1)?.method).toBe('DELETE')
  await page.reload()
  await expect(page.getByText('Benachrichtigungen sind ausgeschaltet.')).toBeVisible()
  await context.close()
})
