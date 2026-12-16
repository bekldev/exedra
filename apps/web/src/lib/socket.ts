import { API_PREFIX, type ServerEvent } from '@exedra/protocol'

const MAX_BACKOFF = 30_000

class ReconnectingSocket {
  private ws: WebSocket | null = null
  private attempts = 0
  private closed = false
  private timer: ReturnType<typeof setTimeout> | null = null

  private readonly path: string
  private readonly onEvent: (e: ServerEvent) => void
  private readonly onState: (open: boolean) => void

  constructor(path: string, onEvent: (e: ServerEvent) => void, onState: (open: boolean) => void) {
    this.path = path
    this.onEvent = onEvent
    this.onState = onState
    this.open()
  }

  private open(): void {
    if (this.closed) return
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${API_PREFIX}${this.path}`
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onopen = () => {
      this.attempts = 0
      this.onState(true)
    }
    ws.onmessage = (msg) => {
      try {
        const event = JSON.parse(String(msg.data)) as ServerEvent
        if (event && event.v === 1) this.onEvent(event)
      } catch {
        // Ignore malformed frames.
      }
    }
    ws.onclose = (ev) => {
      this.ws = null
      if (this.closed) return
      this.onState(false)
      if (ev.code === 4003 || ev.code === 4004) return
      const delay = Math.min(MAX_BACKOFF, 1000 * 2 ** this.attempts++) * (0.5 + Math.random() / 2)
      this.timer = setTimeout(() => this.open(), delay)
    }
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.ws?.close()
  }
}

/** One socket for personal events plus one per server the person belongs to. */
export class SocketManager {
  private readonly user: ReconnectingSocket
  private readonly guilds = new Map<string, ReconnectingSocket>()
  private readonly states = new Map<string, boolean>()

  private readonly onEvent: (e: ServerEvent) => void
  private readonly onOnline: (online: boolean) => void

  constructor(onEvent: (e: ServerEvent) => void, onOnline: (online: boolean) => void) {
    this.onEvent = onEvent
    this.onOnline = onOnline
    this.user = new ReconnectingSocket('/ws/user', onEvent, (open) => this.track('user', open))
  }

  private track(key: string, open: boolean): void {
    const wasOnline = this.states.get('user') === true
    this.states.set(key, open)
    const online = this.states.get('user') === true
    if (key === 'user' && online !== wasOnline) this.onOnline(online)
  }

  setGuilds(ids: string[]): void {
    const wanted = new Set(ids)
    for (const [id, socket] of this.guilds) {
      if (!wanted.has(id)) {
        socket.close()
        this.guilds.delete(id)
      }
    }
    for (const id of wanted) {
      if (!this.guilds.has(id)) {
        this.guilds.set(
          id,
          new ReconnectingSocket(`/ws/guild/${id}`, this.onEvent, (open) => this.track(id, open)),
        )
      }
    }
  }

  close(): void {
    this.user.close()
    for (const s of this.guilds.values()) s.close()
    this.guilds.clear()
  }
}
