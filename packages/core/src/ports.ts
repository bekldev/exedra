import type { AccountEvent, PushPayload, SpaceEvent } from '@exedra/protocol'

/** Values that can be bound to or read from SQL. Binary data is always a Uint8Array. */
export type SqlValue = string | number | null | Uint8Array

export type SqlRow = Record<string, SqlValue>

/** A per-actor SQLite database. Durable Objects and node:sqlite both provide this. */
export interface SqlStorage {
  exec<T extends SqlRow = SqlRow>(query: string, ...params: SqlValue[]): T[]
  transaction<T>(fn: () => T): T
  /** Removes every table and row of this actor. */
  deleteAll(): Promise<void>
}

/**
 * Who a WebSocket belongs to. On the account actor: the account and device id. On a space
 * actor: the member id and the device pseudonym (mdid).
 */
export interface SocketAttachment {
  connId: string
  subject: string
  device: string
  /** The person is using the app on this device right now, as the device reported. */
  active?: boolean
  /** The person lets the other members see when they are online. */
  online?: boolean
  /** The person lets the other members see when they are typing. */
  typing?: boolean
}

export type SocketState = Partial<Pick<SocketAttachment, 'active' | 'online' | 'typing'>>

export type ServerEvent = AccountEvent | SpaceEvent

/** WebSockets connected to one actor. */
export interface SocketHub {
  send(event: ServerEvent, filter?: (a: SocketAttachment) => boolean): void
  close(filter: (a: SocketAttachment) => boolean, code: number, reason: string): void
  count(filter?: (a: SocketAttachment) => boolean): number
  list(): SocketAttachment[]
  update(connId: string, state: SocketState): void
}

export interface Clock {
  now(): number
}

/** One pending wake-up per actor, like a Durable Object alarm. */
export interface Scheduler {
  setAlarm(at: number): void
  /** Lets work finish after the current request has been answered. */
  background(work: Promise<void>): void
}

/** Where a device receives pushes: a Web Push subscription of its browser. */
export interface PushAddress {
  endpoint: string
  p256dh: string
  auth: string
  /** This server's public origin, which push services want to know. */
  origin: string
}

/** Wakes devices whose app is closed. Web Push implements it; other transports can follow. */
export interface PushSender {
  /** 'gone' means the push service does not know the address, usually for good. */
  send(
    address: PushAddress,
    payload: PushPayload,
    options: { ttlSeconds: number },
  ): Promise<'sent' | 'gone' | 'failed'>
}

export interface RealtimeTrackRef {
  sessionId: string
  trackName: string
}

/** Media relay for calls. Cloudflare Realtime implements it; another SFU can replace it. */
export interface MediaProvider {
  readonly available: boolean
  iceServers(): { urls: string[] }[]
  createSession(): Promise<{ sessionId: string }>
  pushTracks(
    sessionId: string,
    sdpOffer: string,
    tracks: { mid: string; trackName: string }[],
  ): Promise<{ sdpAnswer: string }>
  pullTracks(
    sessionId: string,
    tracks: RealtimeTrackRef[],
  ): Promise<{
    sdpOffer: string | null
    requiresImmediateRenegotiation: boolean
    tracks: { mid: string; trackName: string; sessionId: string; error?: string }[]
  }>
  renegotiate(sessionId: string, sdpAnswer: string): Promise<void>
  closeTracks(
    sessionId: string,
    mids: string[],
    sdpOffer?: string,
  ): Promise<{ sdpAnswer: string | null }>
}

export interface PasskeyCredential {
  id: string
  publicKey: Uint8Array
  counter: number
  transports: string[]
}

export type WebAuthnJsonObject = Record<string, unknown>

/** Passkey (WebAuthn) checks. The default implementation uses SimpleWebAuthn. */
export interface PasskeyVerifier {
  registrationOptions(input: {
    rpId: string
    rpName: string
    userId: string
    userName: string
    challenge: string
  }): Promise<WebAuthnJsonObject>
  verifyRegistration(input: {
    response: WebAuthnJsonObject
    expectedChallenge: string
    expectedOrigin: string
    expectedRpId: string
  }): Promise<PasskeyCredential>
  authenticationOptions(input: { rpId: string; challenge: string }): Promise<WebAuthnJsonObject>
  verifyAuthentication(input: {
    response: WebAuthnJsonObject
    expectedChallenge: string
    expectedOrigin: string
    expectedRpId: string
    credential: PasskeyCredential
  }): Promise<{ newCounter: number }>
}
