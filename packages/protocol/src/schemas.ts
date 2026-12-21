import { z } from 'zod'

// The web app runs under a CSP without 'unsafe-eval'. Zod would otherwise probe eval and trigger a
// CSP violation report on every page load.
z.config({ jitless: true })

export const PROTOCOL_VERSION = 2 as const
export const API_PREFIX = `/api/v${PROTOCOL_VERSION}`
/** Account endpoints live below this path, which is also the path of the session cookie. */
export const ACCOUNT_PREFIX = `${API_PREFIX}/account`

export const LIMITS = {
  displayName: 64,
  guildName: 64,
  channelName: 64,
  deviceLabel: 80,
  /** Encrypted names, labels and invite previews. */
  sealedNameBytes: 1024,
  sealedProfileBytes: 2048,
  publicKeyBytes: 4096,
  wrappedKeyBytes: 2048,
  keyringItems: 1000,
  keyringItemBytes: 64 * 1024,
  channelsPerSpace: 50,
  membersPerGuild: 200,
  spacesPerAccountPerDay: 50,
  keyPackagesPerUpload: 40,
  keyPackagesPerDevice: 100,
  keyPackageBytes: 8 * 1024,
  messageBytes: 64 * 1024,
  commitBytes: 1024 * 1024,
  welcomeBytes: 1024 * 1024,
  handoverBytes: 256 * 1024,
  mailboxBytes: 32 * 1024,
  mailboxItemsPerMember: 100,
  messagesPerPage: 200,
  devicesPerAccount: 10,
  callParticipants: 8,
  sdpBytes: 64 * 1024,
  pushEndpointBytes: 1024,
  /** Largest file a person can attach, before encryption. */
  fileBytes: 25_000_000,
  /** Largest encrypted file, with padding. */
  sealedFileBytes: 26 * 1024 * 1024,
  filesPerMessage: 10,
  /** Every attached image may bring a smaller preview as a file of its own. */
  fileRefsPerMessage: 20,
  pendingFilesPerMember: 40,
  mentionsPerMessage: 50,
  /** Different emojis one person can put on a message. */
  emojisPerReaction: 10,
  reactionBytes: 4096,
} as const

/** Encrypted files travel and are stored in chunks of this size; only the last may be shorter. */
export const FILE_CHUNK_BYTES = 1024 * 1024

export function fileChunkCount(sealedSize: number): number {
  return Math.ceil(sealedSize / FILE_CHUNK_BYTES)
}

export function fileChunkLength(sealedSize: number, n: number): number {
  return Math.max(0, Math.min(FILE_CHUNK_BYTES, sealedSize - n * FILE_CHUNK_BYTES))
}

/** Seconds an invite stays valid; only these values are accepted. */
export const INVITE_TTLS = [3600, 86400, 604800] as const

/** MLS ciphersuites a group may use. The first entry is the default for new groups. */
export const CIPHERSUITES = [
  'MLS_256_XWING_AES256GCM_SHA512_Ed25519',
  'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
] as const
export type CiphersuiteName = (typeof CIPHERSUITES)[number]
export const DEFAULT_CIPHERSUITE: CiphersuiteName = CIPHERSUITES[0]

const b64u = /^[A-Za-z0-9_-]*$/

export const Id = z.string().min(8).max(64).regex(b64u)
export type Id = z.infer<typeof Id>

export const Bytes = (maxBytes: number) =>
  z
    .string()
    .regex(b64u)
    .max(Math.ceil((maxBytes * 4) / 3) + 4)

/** A 32-byte random value or hash in base64url. */
export const Secret = Bytes(32).min(40)

const cleanText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (s) => ![...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f),
      'control characters are not allowed',
    )

export const DisplayName = cleanText(LIMITS.displayName)
export const GuildName = cleanText(LIMITS.guildName)
export const ChannelName = cleanText(LIMITS.channelName)
export const DeviceLabel = cleanText(LIMITS.deviceLabel)
export const Ciphersuite = z.enum(CIPHERSUITES)
export const Role = z.enum(['owner', 'admin', 'member'])
export type Role = z.infer<typeof Role>
export const SpaceKind = z.enum(['guild', 'dm'])
export type SpaceKind = z.infer<typeof SpaceKind>
export const ChannelKind = z.enum(['text', 'voice'])
export type ChannelKind = z.infer<typeof ChannelKind>
export const Seq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const Epoch = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const Generation = z.number().int().min(0).max(1_000_000)
export const KeyIndex = z.number().int().min(0).max(1_000_000)

const SealedName = Bytes(LIMITS.sealedNameBytes).min(1)
const SealedProfile = Bytes(LIMITS.sealedProfileBytes).min(1)
const PublicKey = Bytes(LIMITS.publicKeyBytes).min(1)

/** WebAuthn JSON payloads are checked structurally here and cryptographically by the verifier. */
const WebAuthnJson = z
  .object({ id: z.string().max(1024), rawId: z.string().max(1024), type: z.literal('public-key') })
  .passthrough()

// ---------- Account ----------

export const KeyringWrite = z.object({ id: Id, data: Bytes(LIMITS.keyringItemBytes).min(1) })

export const RegisterOptionsRequest = z.object({
  /** Only used for the passkey prompt. The server does not store it. */
  passkeyName: DisplayName,
})
export const RegisterVerifyRequest = z.object({
  token: z.string().max(4096),
  response: WebAuthnJson,
  deviceLabel: SealedName,
  wrappedKey: Bytes(LIMITS.wrappedKeyBytes).min(1).optional(),
  keyring: z.array(KeyringWrite).min(1).max(4),
})
export const LoginOptionsRequest = z.object({}).strict()
export const LoginVerifyRequest = z.object({
  token: z.string().max(4096),
  response: WebAuthnJson,
  /** The device this browser already is, if it kept its local keys. Otherwise a new device is created. */
  deviceId: Id.optional(),
})
const KeyEpoch = z.number().int().min(0)
const WrappedKey = Bytes(LIMITS.wrappedKeyBytes).min(1)
const CredentialId = z.string().min(1).max(1024)

export const UnlockKind = z.enum(['passkey', 'device', 'recovery'])
export type UnlockKind = z.infer<typeof UnlockKind>

/** Stores a copy of the account key together with the keyring item needed to renew it. */
export const UnlockPutRequest = z.object({
  epoch: KeyEpoch,
  data: WrappedKey,
  item: KeyringWrite.extend({ version: z.number().int().min(0) }),
})

/** Replaces the account key: everything sealed with the old one is written again at once. */
export const RenewKeyRequest = z.object({
  epoch: KeyEpoch,
  /** Every keyring item the new ones are based on. The server refuses if any has changed. */
  seen: z.array(z.object({ id: Id, version: z.number().int().min(1) })).max(LIMITS.keyringItems),
  items: z.array(KeyringWrite).min(1).max(LIMITS.keyringItems),
  labels: z.array(z.object({ id: Id, label: SealedName })).max(LIMITS.devicesPerAccount),
  devices: z
    .array(z.object({ id: Id, data: WrappedKey }))
    .min(1)
    .max(LIMITS.devicesPerAccount),
  passkeys: z.array(z.object({ id: CredentialId, data: WrappedKey })).max(100),
  recovery: WrappedKey.nullable(),
})
export type RenewKeyRequest = z.infer<typeof RenewKeyRequest>
export const DeviceLabelRequest = z.object({ label: SealedName })
export const KeyringPutRequest = z.object({
  epoch: KeyEpoch,
  /** The version the client last read; 0 creates the item. */
  version: z.number().int().min(0),
  data: Bytes(LIMITS.keyringItemBytes).min(1),
})
export const LinkCreateRequest = z.object({
  epoch: KeyEpoch,
  proofHash: Secret,
  transfer: Bytes(LIMITS.wrappedKeyBytes).min(1),
})
export const LinkOptionsRequest = z.object({ accountId: Id, linkId: Id, proof: Secret })
export const LinkVerifyRequest = z.object({
  accountId: Id,
  linkId: Id,
  proof: Secret,
  token: z.string().max(4096),
  response: WebAuthnJson,
})
export const LinkClaimRequest = z.object({ proof: Secret })

// ---------- Spaces ----------

export const KeyPackageItem = z.object({
  ciphersuite: Ciphersuite,
  data: Bytes(LIMITS.keyPackageBytes),
  lastResort: z.boolean(),
})

export const MemberRegistration = z.object({
  memberId: Id,
  secretHash: Secret,
  signingKey: PublicKey,
  mailboxKey: PublicKey,
  /** Signature by the signing key over the mailbox key. */
  keySig: Bytes(128).min(1),
  /** Missing while a new member has not received the space keys yet. */
  profile: SealedProfile.optional(),
})
export type MemberRegistration = z.infer<typeof MemberRegistration>

export const DeviceRegistration = z.object({
  mdid: Id,
  signatureKey: PublicKey,
  /** Signature by the member key over this device key. */
  cert: Bytes(128).min(1),
  keyPackages: z.array(KeyPackageItem).min(1).max(LIMITS.keyPackagesPerUpload),
})
export type DeviceRegistration = z.infer<typeof DeviceRegistration>

export const NewChannel = z.object({ id: Id, kind: ChannelKind, name: SealedName.optional() })

export const CreateSpaceRequest = z.object({
  ticket: z.string().max(1024),
  nonce: Secret,
  ciphersuite: Ciphersuite,
  kind: SpaceKind,
  name: SealedName.optional(),
  member: MemberRegistration,
  device: DeviceRegistration,
  channels: z.array(NewChannel).min(1).max(10),
  /** Direct messages: hash of the one-time secret the second person joins with. */
  joinSecretHash: Secret.optional(),
})
export const SpaceAuthRequest = z.object({ memberId: Id, secret: Secret, mdid: Id })
export const RegisterDeviceRequest = z.object({
  memberId: Id,
  secret: Secret,
  device: DeviceRegistration,
})
export const AcceptInviteRequest = z.object({
  ticket: z.string().max(1024),
  nonce: Secret,
  member: MemberRegistration,
  device: DeviceRegistration,
  proof: Secret,
})
export const JoinDmRequest = z.object({
  ticket: z.string().max(1024),
  nonce: Secret,
  joinSecret: Secret,
  member: MemberRegistration,
  device: DeviceRegistration,
  proof: Secret,
})
export const SpaceTicketRequest = z.object({ commitment: Secret })
export const RenameSpaceRequest = z.object({ name: SealedName })
export const ProfileRequest = z.object({ profile: SealedProfile })
export const RotateSecretRequest = z.object({
  /** The hash the server has now, so two devices cannot overwrite each other's new secret. */
  from: Secret,
  secretHash: Secret,
})
export const KeyPackageUpload = z.object({
  keyPackages: z.array(KeyPackageItem).min(1).max(LIMITS.keyPackagesPerUpload),
  /** Drops this device's earlier packages, for a device that lost its local group state. */
  replace: z.boolean().optional(),
})
export const MailboxPostRequest = z.object({ to: Id, data: Bytes(LIMITS.mailboxBytes).min(1) })
export const CreateChannelRequest = NewChannel.extend({ name: SealedName })
export const RenameChannelRequest = z.object({ name: SealedName })
export const CreateInviteRequest = z.object({
  codeHash: Secret,
  ttlSeconds: z.union([z.literal(3600), z.literal(86400), z.literal(604800)]),
  preview: SealedName,
  sealedKey: z.object({ keyIndex: KeyIndex, data: Bytes(256).min(1) }),
})
export const SetRoleRequest = z.object({ role: z.enum(['admin', 'member']) })

// ---------- MLS transport ----------

export const InitGroupRequest = z.object({ generation: Generation, ciphersuite: Ciphersuite })
export const CommitRequest = z.object({
  generation: Generation,
  epoch: Epoch,
  commit: Bytes(LIMITS.commitBytes),
  welcome: Bytes(LIMITS.welcomeBytes).optional(),
  /** MLS application message in the new epoch that carries every space key. */
  handover: Bytes(LIMITS.handoverBytes).min(1),
  /** Index of the newest space key after this commit. */
  keyIndex: KeyIndex,
  added: z.array(Id).max(LIMITS.membersPerGuild * LIMITS.devicesPerAccount),
  removed: z.array(Id).max(LIMITS.membersPerGuild * LIMITS.devicesPerAccount),
})
export const ResetGroupRequest = z.object({ ciphersuite: Ciphersuite })

// ---------- Messages ----------

export const SendMessageRequest = z.object({
  keyIndex: KeyIndex,
  msgId: Id,
  data: Bytes(LIMITS.messageBytes).min(1),
  /** Uploaded files that belong to the message and are deleted with it. */
  files: z.array(Id).max(LIMITS.fileRefsPerMessage).optional(),
})
export const EditMessageRequest = z.object({
  keyIndex: KeyIndex,
  data: Bytes(LIMITS.messageBytes).min(1),
})

/** Replaces everything the member reacted to the message with. */
export const ReactRequest = z.object({
  keyIndex: KeyIndex,
  data: Bytes(LIMITS.reactionBytes).min(1),
})

/** Announces an upload. `size` is the size after padding and encryption. */
export const StartUploadRequest = z.object({
  id: Id,
  size: z.number().int().min(1).max(LIMITS.sealedFileBytes),
})

// ---------- Calls ----------

export const TrackKind = z.enum(['audio', 'video', 'screen'])
export type TrackKind = z.infer<typeof TrackKind>
const Sdp = z.string().min(1).max(LIMITS.sdpBytes)
const Mid = z.string().min(1).max(16)

export const PushTracksRequest = z.object({
  sdp: Sdp,
  tracks: z
    .array(z.object({ mid: Mid, kind: TrackKind }))
    .min(1)
    .max(3),
})
export const PullTracksRequest = z.object({
  tracks: z
    .array(z.object({ mdid: Id, kind: TrackKind }))
    .min(1)
    .max(LIMITS.callParticipants * 3),
})
export const RenegotiateRequest = z.object({ sdp: Sdp })
export const CloseTracksRequest = z.object({
  sdp: Sdp.optional(),
  mids: z
    .array(Mid)
    .min(1)
    .max(LIMITS.callParticipants * 3),
})
export const CallStateRequest = z.object({
  muted: z.boolean(),
  camera: z.boolean(),
  screen: z.boolean(),
})

// ---------- Notifications ----------

export const PushSubscribeRequest = z.object({
  endpoint: z.url().max(LIMITS.pushEndpointBytes),
  /** The browser's public key and secret for encrypted payloads. */
  p256dh: Bytes(65).length(87),
  auth: Bytes(16).length(22),
})
export const MuteRequest = z.object({
  /** An empty string mutes the whole space. */
  channelId: z.union([Id, z.literal('')]),
  muted: z.boolean(),
})

/** What a device sends over a space socket. */
export const SpaceClientEvent = z.discriminatedUnion('type', [
  z.object({ v: z.literal(2), type: z.literal('active'), active: z.boolean() }),
  /** What the person shares with the other members. Both are off until they turn them on. */
  z.object({ v: z.literal(2), type: z.literal('share'), online: z.boolean(), typing: z.boolean() }),
  /** Sealed with the space key: in which channel the person is typing. */
  z.object({ v: z.literal(2), type: z.literal('typing'), data: z.string().max(256).regex(b64u) }),
])
export type SpaceClientEvent = z.infer<typeof SpaceClientEvent>
