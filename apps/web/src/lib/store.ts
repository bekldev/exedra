import { useSyncExternalStore } from 'react'
import type { CallParticipant, GuildSnapshot, MeResponse } from '@exedra/protocol'

export interface ChatMessage {
  seq: number
  senderUserId: string
  senderDeviceId: string
  ts: number
  body: string
  edited: boolean
  undecryptable?: boolean
}

export type ChannelStatus = 'syncing' | 'ready' | 'waiting' | 'error'

export type Route =
  | { name: 'home' }
  | { name: 'guild'; guildId: string; channelId: string | null }
  | { name: 'dm'; channelId: string }
  | { name: 'settings' }
  | { name: 'invite'; guildId: string; code: string }
  | { name: 'link'; userId: string; linkId: string; secret: string }

export interface AppState {
  phase: 'loading' | 'signedOut' | 'starting' | 'ready'
  me: MeResponse | null
  guilds: Record<string, GuildSnapshot>
  messages: Record<string, ChatMessage[]>
  status: Record<string, ChannelStatus>
  unread: Record<string, number>
  verified: Record<string, { fingerprint: string; at: number }>
  calls: Record<string, CallParticipant[]>
  online: boolean
  route: Route
  notice: string | null
}

type Listener = () => void

export class Store<T extends object> {
  private listeners = new Set<Listener>()
  private state: T

  constructor(state: T) {
    this.state = state
  }

  get(): T {
    return this.state
  }

  set(update: Partial<T> | ((s: T) => Partial<T>)): void {
    const patch = typeof update === 'function' ? update(this.state) : update
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((l) => l())
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent)
  const ok = (s: string | undefined) => !!s && /^[A-Za-z0-9_-]{8,64}$/.test(s)
  switch (parts[0]) {
    case 'g':
      if (ok(parts[1]))
        return { name: 'guild', guildId: parts[1]!, channelId: ok(parts[2]) ? parts[2]! : null }
      break
    case 'dm':
      if (ok(parts[1])) return { name: 'dm', channelId: parts[1]! }
      break
    case 'settings':
      return { name: 'settings' }
    case 'invite':
      if (ok(parts[1]) && ok(parts[2]))
        return { name: 'invite', guildId: parts[1]!, code: parts[2]! }
      break
    case 'link':
      if (ok(parts[1]) && ok(parts[2]) && ok(parts[3])) {
        return { name: 'link', userId: parts[1]!, linkId: parts[2]!, secret: parts[3]! }
      }
      break
  }
  return { name: 'home' }
}

export function routeHash(route: Route): string {
  switch (route.name) {
    case 'home':
      return '#/'
    case 'guild':
      return route.channelId ? `#/g/${route.guildId}/${route.channelId}` : `#/g/${route.guildId}`
    case 'dm':
      return `#/dm/${route.channelId}`
    case 'settings':
      return '#/settings'
    case 'invite':
      return `#/invite/${route.guildId}/${route.code}`
    case 'link':
      return `#/link/${route.userId}/${route.linkId}/${route.secret}`
  }
}

export const store = new Store<AppState>({
  phase: 'loading',
  me: null,
  guilds: {},
  messages: {},
  status: {},
  unread: {},
  verified: {},
  calls: {},
  online: true,
  route: parseRoute(location.hash),
  notice: null,
})

export function navigate(route: Route): void {
  const hash = routeHash(route)
  if (location.hash !== hash) location.hash = hash
  store.set({ route })
}

export function useApp<R>(selector: (s: AppState) => R): R {
  return useSyncExternalStore(store.subscribe, () => selector(store.get()))
}
