import WebSocket from 'ws'
import type { ServerEvent } from '@exedra/core'
import { type Harness, type TestSocket, encodeBody } from '@exedra/core/testing'

/** Wraps a `ws` client so tests can wait for specific events. */
export function wrapNodeSocket(ws: WebSocket): Promise<TestSocket> {
  const events: ServerEvent[] = []
  const waiters: { predicate: (e: ServerEvent) => boolean; resolve: (e: ServerEvent) => void }[] =
    []
  ws.on('message', (data) => {
    const event = JSON.parse(String(data)) as ServerEvent
    const i = waiters.findIndex((w) => w.predicate(event))
    if (i >= 0) waiters.splice(i, 1)[0]!.resolve(event)
    else events.push(event)
  })
  return new Promise((resolve, reject) => {
    ws.once('open', () =>
      resolve({
        next(predicate, timeoutMs = 3000) {
          const i = events.findIndex(predicate)
          if (i >= 0) return Promise.resolve(events.splice(i, 1)[0]!)
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('timeout waiting for event')), timeoutMs)
            waiters.push({
              predicate,
              resolve: (e) => {
                clearTimeout(timer)
                res(e)
              },
            })
          })
        },
        send: (data) => ws.send(JSON.stringify(data)),
        close: () => ws.close(),
      }),
    )
    ws.once('unexpected-response', () => reject(new Error('upgrade rejected')))
    ws.once('error', reject)
  })
}

export function httpHarness(origin: string, ipHeader: string): Harness {
  return {
    origin,
    async fetch(path, init) {
      const headers: Record<string, string> = { Origin: init.origin ?? origin, [ipHeader]: init.ip }
      if (init.cookie) headers.Cookie = init.cookie
      Object.assign(headers, init.headers ?? {})
      if (init.body !== undefined && !(init.body instanceof Uint8Array))
        headers['Content-Type'] = 'application/json'
      return fetch(origin + path, {
        method: init.method ?? 'GET',
        headers,
        body: encodeBody(init.body),
      })
    },
    socket(path, cookie, ip) {
      const ws = new WebSocket(origin.replace(/^http/, 'ws') + path, {
        headers: { Cookie: cookie, Origin: origin, [ipHeader]: ip },
      })
      return wrapNodeSocket(ws)
    },
  }
}
