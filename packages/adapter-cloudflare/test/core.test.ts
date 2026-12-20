import { SELF } from 'cloudflare:test'
import type { ServerEvent } from '@exedra/core'
import { type TestSocket, defineCoreSuite, encodeBody } from '@exedra/core/testing'

const origin = 'https://exedra.test'

function wrap(ws: WebSocket): TestSocket {
  const events: ServerEvent[] = []
  const waiters: { predicate: (e: ServerEvent) => boolean; resolve: (e: ServerEvent) => void }[] =
    []
  ws.addEventListener('message', (msg) => {
    const event = JSON.parse(String(msg.data)) as ServerEvent
    const i = waiters.findIndex((w) => w.predicate(event))
    if (i >= 0) waiters.splice(i, 1)[0]!.resolve(event)
    else events.push(event)
  })
  return {
    next(predicate, timeoutMs = 3000) {
      const i = events.findIndex(predicate)
      if (i >= 0) return Promise.resolve(events.splice(i, 1)[0]!)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for event')), timeoutMs)
        waiters.push({
          predicate,
          resolve: (e) => {
            clearTimeout(timer)
            resolve(e)
          },
        })
      })
    },
    send: (data) => ws.send(JSON.stringify(data)),
    close: () => ws.close(),
  }
}

defineCoreSuite('the Cloudflare adapter', async () => ({
  origin,
  async fetch(path, init) {
    const headers = new Headers({ Origin: init.origin ?? origin, 'CF-Connecting-IP': init.ip })
    if (init.cookie) headers.set('Cookie', init.cookie)
    for (const [k, v] of Object.entries(init.headers ?? {})) headers.set(k, v)
    if (init.body !== undefined && !(init.body instanceof Uint8Array))
      headers.set('Content-Type', 'application/json')
    return SELF.fetch(origin + path, {
      method: init.method ?? 'GET',
      headers,
      body: encodeBody(init.body),
    })
  },
  async socket(path, cookie, ip) {
    const res = await SELF.fetch(origin + path, {
      headers: { Upgrade: 'websocket', Cookie: cookie, Origin: origin, 'CF-Connecting-IP': ip },
    })
    const ws = res.webSocket
    if (!ws) throw new Error('upgrade rejected')
    ws.accept()
    return wrap(ws)
  },
}))
