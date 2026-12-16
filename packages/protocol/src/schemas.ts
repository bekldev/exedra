import { z } from 'zod'

// The web app runs under a CSP without 'unsafe-eval'. Zod would otherwise probe eval and trigger a
// CSP violation report on every page load.
z.config({ jitless: true })

export const PROTOCOL_VERSION = 1 as const
export const API_PREFIX = `/api/v${PROTOCOL_VERSION}`

export const LIMITS = {
  displayName: 64,
  guildName: 64,
  channelName: 64,
  deviceLabel: 80,
  channelsPerGuild: 50,
  membersPerGuild: 200,
  guildsPerUser: 100,
  keyPackagesPerUpload: 40,
  keyPackagesPerDevice: 100,
  keyPackageBytes: 8 * 1024,
  applicationMessageBytes: 64 * 1024,
  commitBytes: 1024 * 1024,
  welcomeBytes: 1024 * 1024,
  messagesPerPage: 200,
  devicesPerUser: 10,
  callParticipants: 8,
  sdpBytes: 64 * 1024,
} as const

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
export const ChannelKind = z.enum(['text', 'voice'])
export type ChannelKind = z.infer<typeof ChannelKind>
export const Seq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const Epoch = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const Generation = z.number().int().min(0).max(1_000_000)

/** WebAuthn JSON payloads are checked structurally here and cryptographically by the verifier. */
const WebAuthnJson = z
  .object({ id: z.string().max(1024), rawId: z.string().max(1024), type: z.literal('public-key') })
  .passthrough()

// ---------- Auth ----------

export const RegisterOptionsRequest = z.object({ displayName: DisplayName })
export const RegisterVerifyRequest = z.object({
  token: z.string().max(4096),
  response: WebAuthnJson,
  deviceLabel: DeviceLabel,
})
export const LoginOptionsRequest = z.object({}).strict()
export const LoginVerifyRequest = z.object({
  token: z.string().max(4096),
  response: WebAuthnJson,
  /** The device this browser already is, if it kept its local keys. Otherwise a new device is created. */
  deviceId: Id.optional(),
  deviceLabel: DeviceLabel,
})
export const LinkCreateRequest = z.object({ secretHash: Bytes(32).min(40) })
export const LinkOptionsRequest = z.object({ userId: Id, linkId: Id, secret: Bytes(32).min(40) })
export const LinkVerifyRequest = z.object({
  userId: Id,
  linkId: Id,
  secret: Bytes(32).min(40),
  token: z.string().max(4096),
  response: WebAuthnJson,
  deviceLabel: DeviceLabel,
})

// ---------- Account ----------

export const UpdateProfileRequest = z.object({ displayName: DisplayName })
export const KeyPackageUpload = z.object({
  keyPackages: z
    .array(
      z.object({
        ciphersuite: Ciphersuite,
        data: Bytes(LIMITS.keyPackageBytes),
        lastResort: z.boolean(),
      }),
    )
    .min(1)
    .max(LIMITS.keyPackagesPerUpload),
})

// ---------- Guilds ----------

export const CreateGuildRequest = z.object({ name: GuildName, firstChannelName: ChannelName })
export const RenameGuildRequest = z.object({ name: GuildName })
export const CreateChannelRequest = z.object({ name: ChannelName, kind: ChannelKind })
export const RenameChannelRequest = z.object({ name: ChannelName })
export const CreateInviteRequest = z.object({
  ttlSeconds: z.union([z.literal(3600), z.literal(86400), z.literal(604800)]),
})
export const SetRoleRequest = z.object({ role: z.enum(['admin', 'member']) })
export const CreateDmRequest = z.object({ userId: Id })

// ---------- Channels / MLS transport ----------

export const InitGroupRequest = z.object({ generation: Generation, ciphersuite: Ciphersuite })
export const CommitRequest = z.object({
  generation: Generation,
  epoch: Epoch,
  commit: Bytes(LIMITS.commitBytes),
  welcome: Bytes(LIMITS.welcomeBytes).optional(),
  added: z.array(Id).max(LIMITS.membersPerGuild * LIMITS.devicesPerUser),
  removed: z.array(Id).max(LIMITS.membersPerGuild * LIMITS.devicesPerUser),
})
export const SendMessageRequest = z.object({
  generation: Generation,
  epoch: Epoch,
  data: Bytes(LIMITS.applicationMessageBytes),
})
export const AckRequest = z.object({ seq: Seq })
export const ResetGroupRequest = z.object({ ciphersuite: Ciphersuite })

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
    .array(z.object({ deviceId: Id, kind: TrackKind }))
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
