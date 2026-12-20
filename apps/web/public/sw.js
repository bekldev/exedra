/*
 * Shows notifications while the app is closed. It neither caches nor intercepts requests, so
 * the app itself always comes from the server.
 *
 * A push only says where a tap leads. The visible text comes from this device: the app leaves
 * it in this cache in the person's language.
 */
const TEXTS = 'exedra-push-texts'

async function readTexts() {
  try {
    const response = await (await caches.open(TEXTS)).match('/push-texts')
    return response ? await response.json() : {}
  } catch {
    return {}
  }
}

function readPayload(data) {
  try {
    return data.json()
  } catch {
    return {}
  }
}

const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value)

function targetOf(payload) {
  if (payload.type === 'message' && isId(payload.spaceId) && isId(payload.channelId)) {
    return payload.kind === 'dm'
      ? `#/dm/${payload.spaceId}`
      : `#/g/${payload.spaceId}/${payload.channelId}`
  }
  return '#/'
}

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('push', (event) => {
  const payload = readPayload(event.data)
  event.waitUntil(
    readTexts().then((texts) =>
      // Browsers require a visible notification for every push.
      self.registration.showNotification('Exedra', {
        body: (payload.type === 'request' ? texts.request : texts.message) ?? '',
        icon: '/icon-192.png',
        badge: '/badge.png',
        // One notification per channel: a newer one replaces it.
        tag: isId(payload.channelId) ? payload.channelId : 'exedra',
        renotify: true,
        data: { target: targetOf(payload) },
      }),
    ),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = event.notification.data?.target ?? '#/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      const open = windows.find((w) => w.visibilityState === 'visible') ?? windows[0]
      if (!open) return self.clients.openWindow(`/${target}`)
      await open.focus().catch(() => undefined)
      open.postMessage({ type: 'open', target })
    }),
  )
})
