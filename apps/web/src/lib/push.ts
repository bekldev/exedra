import { fromBase64Url, toBase64Url } from '@exedra/protocol'
import { t } from '../i18n/index.ts'
import { store } from './store.ts'

/*
 * Notifications while the app is closed. They are on by default: the browser only asks once for
 * permission. The choice belongs to this browser and is never sent to the server.
 */

/**
 * starting: the push service can take several seconds on first use. ask: the browser has not been asked yet. install: iOS only allows this for web apps on the
 * home screen. denied: blocked in the browser's own settings.
 */
export type PushState = 'starting' | 'unsupported' | 'install' | 'ask' | 'denied' | 'off' | 'on'

export interface PushKeys {
  endpoint: string
  p256dh: string
  auth: string
}

const OFF_KEY = 'exedra.push.off'
const ASKED_KEY = 'exedra.push.asked'
/** The service worker reads its texts from this cache, see public/sw.js. */
const TEXTS_CACHE = 'exedra-push-texts'

function getFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function setFlag(key: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch {
    // Not persisted; the choice still applies until the app closes.
  }
}

function supported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

function needsInstall(): boolean {
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  return ios && !window.matchMedia('(display-mode: standalone)').matches
}

/** A new account starts with the defaults, whatever was chosen in this browser before. */
export function resetPushChoice(): void {
  setFlag(OFF_KEY, false)
  setFlag(ASKED_KEY, false)
}

/** Whether the app should still bring up notifications by itself. */
export function shouldAsk(): boolean {
  return !getFlag(ASKED_KEY)
}

export function markAsked(): void {
  setFlag(ASKED_KEY, true)
}

/** Leaves the visible texts for the service worker in the current language. */
export async function savePushTexts(): Promise<void> {
  if (!supported()) return
  const texts = { message: t('push.newMessage'), request: t('push.newRequest') }
  const cache = await caches.open(TEXTS_CACHE)
  await cache.put('/push-texts', Response.json(texts))
}

/** Removes shown notifications for a channel, or those without one. */
export async function closeNotifications(tag = 'exedra'): Promise<void> {
  if (!supported()) return
  const registration = await navigator.serviceWorker.getRegistration()
  for (const n of (await registration?.getNotifications({ tag })) ?? []) n.close()
}

/** Ends this browser's subscription. The server forgets the address with the next push. */
export async function dropSubscription(): Promise<void> {
  if (!supported()) return
  try {
    const registration = await navigator.serviceWorker.getRegistration()
    const subscription = await registration?.pushManager.getSubscription()
    await subscription?.unsubscribe()
    for (const n of (await registration?.getNotifications()) ?? []) n.close()
  } catch {
    // Without a working push service there is nothing to end.
  }
}

let listening = false

/** A tap on a notification leads to its channel in the window that is already open. */
function listenForTaps(): void {
  if (listening) return
  listening = true
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { type?: unknown; target?: unknown } | null
    if (data?.type === 'open' && typeof data.target === 'string' && data.target.startsWith('#/')) {
      location.hash = data.target
    }
  })
  navigator.serviceWorker.startMessages()
}

export class PushClient {
  /** The address every space should know, or null if none should. */
  keys: PushKeys | null = null
  private readonly serverKey: string
  private readonly onChange: () => void

  constructor(serverKey: string, onChange: () => void) {
    this.serverKey = serverKey
    this.onChange = onChange
  }

  private show(push: PushState): void {
    store.set({ push })
  }

  /** Restores the subscription when the app starts. Never asks for permission. */
  async start(): Promise<void> {
    if (!supported()) {
      this.show(needsInstall() ? 'install' : 'unsupported')
      return
    }
    listenForTaps()
    await savePushTexts().catch(() => undefined)
    if (getFlag(OFF_KEY)) this.show('off')
    else if (Notification.permission === 'granted') await this.subscribe()
    else this.show(Notification.permission === 'denied' ? 'denied' : 'ask')
  }

  /** Must run in response to a click: browsers only then show their question. */
  async enable(): Promise<void> {
    if (!supported()) return
    markAsked()
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') {
      this.show(permission === 'denied' ? 'denied' : 'ask')
      return
    }
    setFlag(OFF_KEY, false)
    await this.subscribe()
  }

  async disable(): Promise<void> {
    setFlag(OFF_KEY, true)
    this.keys = null
    this.show('off')
    this.onChange()
    await dropSubscription()
  }

  private async subscribe(): Promise<void> {
    this.show('starting')
    try {
      const registration = await navigator.serviceWorker.register('/sw.js')
      await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      const key = subscription?.options.applicationServerKey
      if (subscription && (!key || toBase64Url(new Uint8Array(key)) !== this.serverKey)) {
        // The server's key changed, so it can no longer reach the old address.
        await subscription.unsubscribe()
        subscription = null
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: fromBase64Url(this.serverKey) as Uint8Array<ArrayBuffer>,
      })
      if (getFlag(OFF_KEY)) {
        // Turned off in another tab while the push service was still answering.
        await subscription.unsubscribe()
        this.show('off')
        return
      }
      const part = (name: PushEncryptionKeyName) =>
        toBase64Url(new Uint8Array(subscription.getKey(name)!))
      this.keys = {
        endpoint: subscription.endpoint,
        p256dh: part('p256dh'),
        auth: part('auth'),
      }
      this.show('on')
      this.onChange()
    } catch {
      // Some browsers offer the interface without a push service behind it.
      this.show('unsupported')
    }
  }
}
