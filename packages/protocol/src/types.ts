import type { ChannelKind, CiphersuiteName, Role, SpaceKind, TrackKind } from './schemas.ts'

// ---------- Account ----------

export interface DeviceInfo {
  id: string
  /** Encrypted with the account key; empty until the device has set it. */
  label: string
  createdAt: number
  lastSeenDay: number
}

export interface AccountResponse {
  accountId: string
  deviceId: string
  devices: DeviceInfo[]
  /** Counts how often the account key was renewed. */
  keyEpoch: number
  /** A device was removed since, so one of the others should renew the account key. */
  keyStale: boolean
  /** The account key sealed for the passkey this session signed in with, if it has a copy. */
  wrappedKey: string | null
  /** The account key sealed for this device, if it has a copy. */
  deviceKey: string | null
  /** The account key sealed for the recovery code, if the account has one. */
  recoveryKey: string | null
  /** Credential ids of all passkeys with a copy of the account key. */
  passkeys: string[]
  /** The key browsers need to subscribe to this server's pushes. */
  pushKey: string
}

export interface SessionStarted {
  accountId: string
  deviceId: string
  /** True when the server created a new device for this sign-in. */
  newDevice: boolean
  wrappedKey: string | null
  keyEpoch: number
}

export interface KeyringItem {
  id: string
  version: number
  data: string
}

export interface LinkCreated {
  linkId: string
  expiresAt: number
}

// ---------- Spaces ----------

export interface SpaceDevice {
  mdid: string
  signatureKey: string
  /** Signature by the member key over the device key. */
  cert: string
  createdAt: number
  removed: boolean
}

export interface SpaceMember {
  memberId: string
  role: Role
  signingKey: string
  mailboxKey: string
  keySig: string
  profile: string | null
  /** Former members stay listed so their old messages keep a name and a verifiable key. */
  left: boolean
  joinedAt: number
  devices: SpaceDevice[]
  /** Proof that the member knew the invite or join secret. Checked by clients before they add it. */
  join: { invite: string | null; proof: string } | null
}

export interface SpaceChannel {
  id: string
  kind: ChannelKind
  name: string | null
  position: number
}

export interface SpaceInvite {
  codeHash: string
  /** The invite key, sealed with the space key that was current when the invite was made. */
  sealedKey: { keyIndex: number; data: string }
  expiresAt: number
}

export interface MlsStatus {
  generation: number
  ciphersuite: CiphersuiteName
  /** False after a reset until a device starts the new group. */
  initialized: boolean
  epoch: number
  keyIndex: number
  /** Someone left or lost a device: the next commit must introduce a new space key. */
  rotationNeeded: boolean
  lastSeq: number
  inGroup: boolean
  pendingAdds: number
  pendingRemoves: number
}

export interface SpaceSnapshot {
  spaceId: string
  kind: SpaceKind
  name: string | null
  myMemberId: string
  myMdid: string
  members: SpaceMember[]
  channels: SpaceChannel[]
  invites: SpaceInvite[]
  calls: Record<string, CallParticipant[]>
  /** This device receives pushes for the space. */
  push: boolean
  /** Channels this member muted on all devices; an empty string mutes the whole space. */
  muted: string[]
  mls: MlsStatus
}

export interface MemberToken {
  token: string
  expiresAt: number
}

export interface InvitePreview {
  preview: string
  memberCount: number
  expiresAt: number
}

export interface PendingAdd {
  memberId: string
  mdid: string
  keyPackage: string
}

export interface SyncResponse {
  generation: number
  epoch: number
  keyIndex: number
  rotationNeeded: boolean
  adds: PendingAdd[]
  removes: { memberId: string; mdid: string }[]
  missingKeyPackages: string[]
}

export interface HandshakeItem {
  seq: number
  generation: number
  epoch: number
  kind: 'commit' | 'reset'
  senderMdid: string
  data: string
  handover: string | null
  keyIndex: number
  ts: number
}

export interface WelcomeItem {
  id: number
  seq: number
  generation: number
  data: string
  /** The handover of the commit that added this device: every space key so far. */
  handover: string | null
}

export interface MailboxItem {
  id: number
  data: string
  ts: number
}

// ---------- Messages ----------

/** One member's reaction to a message. The server does not see which emojis it holds. */
export interface StoredReaction {
  memberId: string
  mdid: string
  keyIndex: number
  data: string
}

export interface StoredMessage {
  seq: number
  msgId: string
  keyIndex: number
  memberId: string
  mdid: string
  data: string
  ts: number
  editedTs: number | null
  reactions: StoredReaction[]
}

export interface MessagesPage {
  messages: StoredMessage[]
  lastSeq: number
  /** True when older messages exist before the first one returned. */
  more: boolean
}

/** Edits and deletions since a cursor, so that a device can update what it keeps of a channel. */
export interface ChangesPage {
  /** The message as it is now, or null if it was deleted. */
  changes: { seq: number; message: StoredMessage | null }[]
  /** Where the next request continues. */
  cursor: number
  lastSeq: number
  more: boolean
}

// ---------- Calls ----------

export interface CallParticipant {
  memberId: string
  mdid: string
  muted: boolean
  camera: boolean
  screen: boolean
  tracks: TrackKind[]
}

export interface CallJoinResponse {
  sessionId: string
  iceServers: { urls: string[] }[]
  participants: CallParticipant[]
  limits: CallLimits
}

export interface CallLimits {
  audioBitrate: number
  videoBitrate: number
  videoMaxWidth: number
  videoMaxHeight: number
  videoMaxFramerate: number
  screenBitrate: number
  screenMaxWidth: number
  screenMaxHeight: number
  screenMaxFramerate: number
}

export interface PulledTrack {
  mid: string
  mdid: string
  kind: TrackKind
}

export interface PullResponse {
  sdp: string | null
  requiresImmediateRenegotiation: boolean
  tracks: PulledTrack[]
}

// ---------- Notifications ----------

/**
 * What a push carries, encrypted for the receiving browser: only where a tap leads. The
 * message itself and its author stay out of it.
 */
export type PushPayload =
  | { v: 2; type: 'message'; kind: SpaceKind; spaceId: string; channelId: string }
  | { v: 2; type: 'request' }

// ---------- Events ----------

export type AccountEvent =
  | { v: 2; type: 'hello'; connId: string }
  | { v: 2; type: 'account_changed' }
  | { v: 2; type: 'keyring_changed'; id: string }
  | { v: 2; type: 'session_revoked' }

export type SpaceEvent =
  | { v: 2; type: 'hello'; connId: string }
  | { v: 2; type: 'space_changed' }
  | { v: 2; type: 'space_removed' }
  | { v: 2; type: 'message'; channelId: string; message: StoredMessage }
  | { v: 2; type: 'message_updated'; channelId: string; message: StoredMessage }
  | { v: 2; type: 'message_deleted'; channelId: string; seq: number }
  | {
      v: 2
      type: 'reaction'
      channelId: string
      seq: number
      memberId: string
      /** Null when the member took the reaction back. */
      reaction: StoredReaction | null
    }
  | { v: 2; type: 'handshake'; seq: number }
  | { v: 2; type: 'sync' }
  | { v: 2; type: 'welcome' }
  | { v: 2; type: 'mailbox' }
  | { v: 2; type: 'call'; channelId: string; participants: CallParticipant[] }
  /** Members who share their status and have the app open; `active` while they use it. */
  | { v: 2; type: 'presence'; members: { memberId: string; active: boolean }[] }
  | { v: 2; type: 'typing'; memberId: string; data: string }

export interface ApiErrorBody {
  error: string
}
