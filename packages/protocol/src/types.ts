import type { ChannelKind, CiphersuiteName, Role, TrackKind } from './schemas.ts'

export interface DeviceInfo {
  id: string
  label: string
  createdAt: number
  lastSeenDay: number
}

export interface GuildSummary {
  id: string
  name: string
  role: Role
}

export interface DmSummary {
  channelId: string
  peerId: string
  peerName: string
}

export interface MeResponse {
  userId: string
  deviceId: string
  displayName: string
  devices: DeviceInfo[]
  guilds: GuildSummary[]
  dms: DmSummary[]
}

export interface ChannelInfo {
  id: string
  name: string
  kind: ChannelKind
  position: number
}

export interface MemberInfo {
  userId: string
  displayName: string
  role: Role
  deviceIds: string[]
}

export interface GuildSnapshot {
  id: string
  name: string
  myRole: Role
  channels: ChannelInfo[]
  members: MemberInfo[]
  calls: Record<string, CallParticipant[]>
}

export interface InvitePreview {
  guildId: string
  guildName: string
  memberCount: number
  expiresAt: number
}

export interface InviteCreated {
  code: string
  expiresAt: number
}

export interface ChannelState {
  channelId: string
  kind: ChannelKind | 'dm'
  generation: number
  ciphersuite: CiphersuiteName
  initialized: boolean
  epoch: number
  lastSeq: number
  inGroup: boolean
  joinedSeq: number | null
  pendingAdds: number
  pendingRemoves: number
}

export interface PendingAdd {
  userId: string
  deviceId: string
  keyPackage: string
}

export interface SyncResponse {
  generation: number
  epoch: number
  adds: PendingAdd[]
  removes: { userId: string; deviceId: string }[]
  missingKeyPackages: string[]
}

export interface StoredMessage {
  seq: number
  generation: number
  epoch: number
  kind: 'app' | 'commit' | 'reset'
  senderUserId: string
  senderDeviceId: string
  data: string
  ts: number
}

export interface MessagesPage {
  messages: StoredMessage[]
  lastSeq: number
  deleted: number[]
}

export interface WelcomeItem {
  id: number
  channelId: string
  generation: number
  data: string
}

export interface CallParticipant {
  userId: string
  deviceId: string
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
  deviceId: string
  kind: TrackKind
}

export interface PullResponse {
  sdp: string | null
  requiresImmediateRenegotiation: boolean
  tracks: PulledTrack[]
}

export type ChannelEvent =
  | { kind: 'message'; message: StoredMessage }
  | { kind: 'deleted'; seq: number }
  | { kind: 'sync'; reason: 'members' | 'reset' | 'rejoin' }

export type ServerEvent =
  | { v: 1; type: 'hello'; connId: string }
  | { v: 1; type: 'account_changed' }
  | { v: 1; type: 'guild_changed'; guildId: string }
  | { v: 1; type: 'guild_removed'; guildId: string }
  | { v: 1; type: 'welcome'; channelId: string }
  | { v: 1; type: 'channel'; channelId: string; event: ChannelEvent }
  | { v: 1; type: 'call'; channelId: string; participants: CallParticipant[] }
  | { v: 1; type: 'session_revoked' }

export interface ApiErrorBody {
  error: string
}
