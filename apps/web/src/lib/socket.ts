import {
  ACCOUNT_PREFIX,
  API_PREFIX,
  type AccountEvent,
  type SpaceClientEvent,
  type SpaceEvent,
} from '@exedra/protocol'
import { SHARE_NOTHING, type Share } from './store.ts'

const MAX_BACKOFF = 30_000
/** Close codes after which reconnecting is pointless: revoked, removed, space deleted. */
const FINAL_CODES = new Set([4001, 4003, 4004])

class ReconnectingSocket<E> {
  private ws: WebSocket | null = null
  private attempts = 0
  private closed = false
  private timer: ReturnType<typeof setTimeout> | null = null

  private readonly url: () => Promise<string | null>
  private readonly onEvent: (e: E) => void
  private readonly onState: (open: boolean, final: boolean) => void

  constructor(
    url: () => Promise<string | null>,
    onEvent: (e: E) => void,
    onState: (open: boolean, final: boolean) => void,
  ) {
    this.url = url
    this.onEvent = onEvent
    this.onState = onState
    void this.open()
  }

  private retry(): void {
    if (this.closed) return
    const delay = Math.min(MAX_BACKOFF, 1000 * 2 ** this.attempts++) * (0.5 + Math.random() / 2)
    this.timer = setTimeout(() => void this.open(), delay)
  }

  private async open(): Promise<void> {
    this.timer = null
    if (this.closed) return
    let path: string | null
    try {
      path = await this.url()
    } catch {
      this.retry()
      return
    }
    if (this.closed || path === null) return
    const ws = new WebSocket(
      `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`,
    )
    this.ws = ws
    ws.onopen = () => {
      this.attempts = 0
      this.onState(true, false)
    }
    ws.onmessage = (msg) => {
      try {
        const event = JSON.parse(String(msg.data)) as { v?: number }
        if (event && event.v === 2) this.onEvent(event as E)
      } catch {
        // Ignore malformed frames.
      }
    }
    ws.onclose = (ev) => {
      this.ws = null
      if (this.closed) return
      const final = FINAL_CODES.has(ev.code)
      this.onState(false, final)
      if (!final) this.retry()
    }
  }

  send(data: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(data))
  }

  /** Reconnects now instead of after the current delay. */
  wake(): void {
    if (this.closed || !this.timer) return
    clearTimeout(this.timer)
    this.attempts = 0
    void this.open()
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.ws?.close()
  }
}

export interface SpaceSocketSource {
  /** A fresh member token, or null if this device can no longer sign in to the space. */
  token(spaceId: string): Promise<string | null>
  onEvent(spaceId: string, event: SpaceEvent): void
  onClosed(spaceId: string): void
  /** The connection to a space opened or broke. */
  onState(spaceId: string, open: boolean): void
}

/**
 * One socket for account events and one per space. Space sockets authenticate with a member
 * token, never with the account cookie, so the server cannot link them to the account.
 */
export class SocketManager {
  private readonly account: ReconnectingSocket<AccountEvent>
  private readonly spaces = new Map<string, ReconnectingSocket<SpaceEvent>>()
  private accountOpen = false
  private active = false
  private share: Share = SHARE_NOTHING

  private readonly source: SpaceSocketSource

  constructor(
    onAccountEvent: (e: AccountEvent) => void,
    onOnline: (online: boolean) => void,
    source: SpaceSocketSource,
  ) {
    this.source = source
    this.account = new ReconnectingSocket<AccountEvent>(
      async () => `${ACCOUNT_PREFIX}/ws`,
      onAccountEvent,
      (open) => {
        if (open !== this.accountOpen) onOnline(open)
        this.accountOpen = open
      },
    )
  }

  setSpaces(ids: string[]): void {
    const wanted = new Set(ids)
    for (const [id, socket] of this.spaces) {
      if (!wanted.has(id)) {
        socket.close()
        this.spaces.delete(id)
      }
    }
    for (const id of wanted) {
      if (this.spaces.has(id)) continue
      const socket = new ReconnectingSocket<SpaceEvent>(
        async () => {
          const token = await this.source.token(id)
          return token ? `${API_PREFIX}/s/${id}/ws?token=${encodeURIComponent(token)}` : null
        },
        (e) => this.source.onEvent(id, e),
        (open, final) => {
          // A new connection counts as inactive and sharing nothing until the device says otherwise.
          if (open) this.report(socket, true)
          this.source.onState(id, open)
          if (final) this.source.onClosed(id)
        },
      )
      this.spaces.set(id, socket)
    }
  }

  private report(socket: ReconnectingSocket<SpaceEvent>, fresh = false): void {
    if (!fresh || this.active) {
      socket.send({ v: 2, type: 'active', active: this.active } satisfies SpaceClientEvent)
    }
    if (fresh && !this.share.online && !this.share.typing) return
    socket.send({ v: 2, type: 'share', ...this.share } satisfies SpaceClientEvent)
  }

  /** What this person lets the other members see. */
  setShare(share: Share): void {
    this.share = share
    for (const socket of this.spaces.values()) {
      socket.send({ v: 2, type: 'share', ...share } satisfies SpaceClientEvent)
    }
  }

  send(spaceId: string, event: SpaceClientEvent): void {
    this.spaces.get(spaceId)?.send(event)
  }

  /** Tells every space whether this device is in use, so it needs no push. */
  setActive(active: boolean): void {
    this.active = active
    if (active) this.account.wake()
    for (const socket of this.spaces.values()) {
      if (active) socket.wake()
      this.report(socket)
    }
  }

  close(): void {
    this.account.close()
    for (const s of this.spaces.values()) s.close()
    this.spaces.clear()
  }
}
