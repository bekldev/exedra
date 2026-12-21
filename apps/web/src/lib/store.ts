import { useSyncExternalStore } from 'react'
import type { Attachment, CallParticipant, ChannelKind, Role, SpaceKind } from '@exedra/protocol'
import type { PushState } from './push.ts'

export interface MessageRef {
  seq: number
  msgId: string
}

/** What a person writes, with mention marks in the body. */
export interface MessageDraft {
  body: string
  reply: MessageRef | null
  mentions: string[]
}

export interface Reaction {
  memberId: string
  emojis: string[]
}

export interface ChatMessage {
  seq: number
  msgId: string
  memberId: string
  mdid: string
  ts: number
  body: string
  files: Attachment[]
  /** The message this one answers. */
  reply: MessageRef | null
  /** Member ids for the mention marks in the body, in their order. */
  mentions: string[]
  reactions: Reaction[]
  rev: number
  edited: boolean
  /** The space key for this message has not reached this device yet. */
  pending?: boolean
  undecryptable?: boolean
  /** Decrypted, but the signature did not match a certified device of the author. */
  unverified?: boolean
}

export interface MemberView {
  memberId: string
  role: Role
  name: string | null
  signingKey: string
  left: boolean
  deviceCount: number
}

export interface ChannelView {
  id: string
  kind: ChannelKind
  name: string | null
  position: number
}

export interface SpaceView {
  spaceId: string
  kind: SpaceKind
  name: string | null
  myMemberId: string
  myRole: Role
  members: MemberView[]
  channels: ChannelView[]
  /** Direct messages: who the other person is in the guild the invite came through. */
  peer: { spaceId: string; memberId: string } | null
  joinedAt: number
  /** Muted channels; an empty string mutes the whole space. */
  muted: string[]
}

/**
 * ready: this device holds the current space key. waiting: someone in the space still has to
 * hand it over. syncing: first load. error: the space could not be loaded.
 */
export type SpaceStatus = 'syncing' | 'ready' | 'waiting' | 'error'

export interface DeviceView {
  id: string
  label: string
  createdAt: number
  lastSeenDay: number
  current: boolean
}

export interface AccountView {
  accountId: string
  deviceId: string
  displayName: string
  devices: DeviceView[]
  /** The passkey of this session can unlock the account key on any device. */
  passkeyUnlock: boolean
  /** The account has a recovery code that unlocks the account key after signing in. */
  recoveryCode: boolean
}

export interface SearchState {
  spaceId: string
  query: string
  scope: 'channel' | 'space'
  author: string | null
}

export type Route =
  | { name: 'home' }
  | { name: 'guild'; spaceId: string; channelId: string | null }
  | { name: 'dm'; spaceId: string }
  | { name: 'settings' }
  | { name: 'invite'; spaceId: string; secret: string }
  | { name: 'link'; accountId: string; linkId: string; secret: string }

export interface AppState {
  /** locked: signed in, but this device does not hold the account key yet. */
  phase: 'loading' | 'signedOut' | 'locked' | 'starting' | 'ready'
  account: AccountView | null
  spaces: Record<string, SpaceView>
  status: Record<string, SpaceStatus>
  messages: Record<string, ChatMessage[]>
  /** Whether older messages exist on the server for a channel. */
  more: Record<string, boolean>
  /** Channels whose loaded part of the history ends before the newest message. */
  detached: Record<string, boolean>
  /** The message a click on a quote or a search result leads to. */
  jump: { channelId: string; seq: number } | null
  /** The open search; it stays while the person looks at results in other channels. */
  search: SearchState | null
  unread: Record<string, number>
  /** Channels with unread messages that mention or answer this person. */
  mentioned: Record<string, boolean>
  /** Answered messages outside the loaded history, by channel and number; null if deleted. */
  quoted: Record<string, Record<number, ChatMessage | null>>
  /** Confirmed safety codes, keyed by `spaceId:memberId`. */
  verified: Record<string, { fingerprint: string; at: number }>
  /** Current safety code fingerprints, keyed by `spaceId:memberId`. */
  safety: Record<string, string>
  calls: Record<string, CallParticipant[]>
  /** What this person lets others see; synced across their devices. */
  share: Share
  /** Members who share their status and have the app open, by space; true while in use. */
  presence: Record<string, Record<string, boolean>>
  /** Who is typing, by channel and member, with the time until it is shown. */
  typing: Record<string, Record<string, number>>
  online: boolean
  /** Notifications on this device. */
  push: PushState
  route: Route
  notice: string | null
}

/** What a person lets the other members see. */
export interface Share {
  online: boolean
  typing: boolean
}

export const SHARE_NOTHING: Share = { online: false, typing: false }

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
        return { name: 'guild', spaceId: parts[1]!, channelId: ok(parts[2]) ? parts[2]! : null }
      break
    case 'dm':
      if (ok(parts[1])) return { name: 'dm', spaceId: parts[1]! }
      break
    case 'settings':
      return { name: 'settings' }
    case 'invite':
      if (ok(parts[1]) && ok(parts[2]))
        return { name: 'invite', spaceId: parts[1]!, secret: parts[2]! }
      break
    case 'link':
      if (ok(parts[1]) && ok(parts[2]) && ok(parts[3])) {
        return { name: 'link', accountId: parts[1]!, linkId: parts[2]!, secret: parts[3]! }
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
      return route.channelId ? `#/g/${route.spaceId}/${route.channelId}` : `#/g/${route.spaceId}`
    case 'dm':
      return `#/dm/${route.spaceId}`
    case 'settings':
      return '#/settings'
    case 'invite':
      return `#/invite/${route.spaceId}/${route.secret}`
    case 'link':
      return `#/link/${route.accountId}/${route.linkId}/${route.secret}`
  }
}

export const emptyState = {
  account: null,
  spaces: {},
  status: {},
  messages: {},
  more: {},
  detached: {},
  jump: null,
  search: null,
  unread: {},
  mentioned: {},
  quoted: {},
  verified: {},
  safety: {},
  calls: {},
  share: SHARE_NOTHING,
  presence: {},
  typing: {},
} satisfies Partial<AppState>

export const store = new Store<AppState>({
  phase: 'loading',
  ...emptyState,
  online: true,
  push: 'starting',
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
