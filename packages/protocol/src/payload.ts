import { z } from 'zod'
import { Id, LIMITS, SpaceKind } from './schemas.ts'

export const MAX_TEXT_LENGTH = 4000

/*
 * Plaintext formats that only clients see. The server stores and relays them as ciphertext.
 */

const B64 = z.string().regex(/^[A-Za-z0-9_-]*$/)
const Key32 = B64.length(43)

/** Where an encrypted file is stored and what it takes to open and check it. */
export const FileRef = z.object({
  id: Id,
  key: Key32,
  /** SHA-256 of the content. The message signature covers it, so nobody can swap the file. */
  hash: Key32,
  /** Size of the content in bytes, without the padding the server sees. */
  size: z.number().int().min(0).max(LIMITS.fileBytes),
})
export type FileRef = z.infer<typeof FileRef>

const Pixels = z.number().int().min(1).max(100_000)

export const Attachment = FileRef.extend({
  name: z.string().min(1).max(255),
  type: z.string().max(100),
  /** Images: how much room they need, so the timeline does not jump while they load. */
  width: Pixels.optional(),
  height: Pixels.optional(),
  /** A smaller version of a large image. */
  preview: FileRef.extend({ type: z.string().max(100) }).optional(),
})
export type Attachment = z.infer<typeof Attachment>

/**
 * Stands for a mention inside a message body: the n-th of these characters belongs to the n-th
 * entry of `mentions`. The name comes from the reader's member list, so it stays current.
 */
export const MENTION_MARK = '\uFFFC'

/** The content of a chat message. Edits replace the stored ciphertext and raise `rev`. */
export const MessageContent = z
  .object({
    v: z.literal(2),
    t: z.literal('text'),
    body: z.string().max(MAX_TEXT_LENGTH),
    rev: z.number().int().min(0).max(10_000),
    files: z.array(Attachment).min(1).max(LIMITS.filesPerMessage).optional(),
    /** The message this one answers. Clients load it themselves, so nobody can misquote it. */
    reply: z.object({ seq: z.number().int().min(1), msgId: Id }).optional(),
    mentions: z.array(Id).min(1).max(LIMITS.mentionsPerMessage).optional(),
  })
  .refine((c) => c.body.length > 0 || c.files !== undefined, 'a message needs text or a file')
export type MessageContent = z.infer<typeof MessageContent>

const PICTURE =
  '\\p{Extended_Pictographic}(?:\\ufe0f|\\p{Emoji_Modifier})?(?:[\\u{e0020}-\\u{e007e}]+\\u{e007f})?'

/** Exactly one emoji, so that a reaction cannot carry other text. */
export const Emoji = z
  .string()
  .max(40)
  .regex(
    new RegExp(
      `^(?:\\p{Regional_Indicator}{2}|[0-9#*]\\ufe0f?\\u20e3|${PICTURE}(?:\\u200d${PICTURE})*)$`,
      'u',
    ),
  )

/** Everything one person reacted to a message with. */
export const ReactionContent = z.object({
  v: z.literal(2),
  t: z.literal('reaction'),
  emojis: z.array(Emoji).min(1).max(LIMITS.emojisPerReaction),
})
export type ReactionContent = z.infer<typeof ReactionContent>

/** Sent inside the space's MLS group with every commit: all space keys and known member keys. */
export const Handover = z.object({
  v: z.literal(2),
  t: z.literal('handover'),
  keys: z.array(Key32).min(1).max(1000),
  /** Member signing keys seen in the group so far, so new members can verify old messages. */
  ledger: z.record(Id, B64.max(200)),
})
export type Handover = z.infer<typeof Handover>

/** Invitation to a direct message, sealed to the recipient's mailbox key in a shared guild. */
export const DmInvite = z.object({
  v: z.literal(2),
  t: z.literal('dm_invite'),
  spaceId: Id,
  joinSecret: Key32,
  proofKey: Key32,
  /** The inviter's member id and signing key inside the new direct message. */
  peerMemberId: Id,
  peerKey: B64.max(200),
  /** The inviter's member id in the guild the invite was sent through. */
  from: Id,
})
export type DmInvite = z.infer<typeof DmInvite>

export const Profile = z.object({
  v: z.literal(2),
  displayName: z.string().min(1).max(64),
})
export type Profile = z.infer<typeof Profile>

export const InvitePreviewContent = z.object({
  v: z.literal(2),
  name: z.string().min(1).max(64),
})
export type InvitePreviewContent = z.infer<typeof InvitePreviewContent>

const KeyPair = z.object({ pub: B64.max(6000), priv: B64.max(6000) })

/** The keyring's root item: account-wide secrets that every device needs. */
export const KeyringRoot = z.object({
  v: z.literal(2),
  t: z.literal('root'),
  displayName: z.string().min(1).max(64),
  /** Derives a device's pseudonym inside each space. */
  seed: Key32,
  /** Safety codes the person confirmed, keyed by `spaceId:memberId`. */
  verified: z.record(z.string().max(140), z.object({ fingerprint: B64.max(64), at: z.number() })),
  /** Whether others may see when the person is online and typing. Off when missing. */
  share: z.object({ online: z.boolean(), typing: z.boolean() }).optional(),
})
export type KeyringRoot = z.infer<typeof KeyringRoot>

/** One keyring item per space the account belongs to. */
export const KeyringSpace = z.object({
  v: z.literal(2),
  t: z.literal('space'),
  spaceId: Id,
  kind: SpaceKind,
  memberId: Id,
  /** The newest member secret first; older ones stay until the server has taken the new one. */
  secrets: z.array(Key32).min(1).max(4),
  memberKey: KeyPair,
  mailboxKey: KeyPair,
  keys: z.array(Key32).max(1000),
  ledger: z.record(Id, B64.max(200)),
  /** Direct messages: the key the invited person proves knowledge of when joining. */
  proofKey: Key32.optional(),
  /** Direct messages: who the other person is in the guild the invite went through. */
  peer: z.object({ spaceId: Id, memberId: Id }).optional(),
  joinedAt: z.number(),
})
export type KeyringSpace = z.infer<typeof KeyringSpace>

/**
 * One keyring item per way to unlock the account key: what it takes to seal a new account key for
 * it. The secrets that open those copies are not in here.
 */
export const KeyringUnlock = z.object({
  v: z.literal(2),
  t: z.literal('unlock'),
  /** `passkey:<credential id>`, `device:<device id>` or `recovery`. */
  name: z.string().min(1).max(1100),
  pub: B64.max(4096),
  auth: Key32,
  /** The device that set it up. A recovery code ends with the device that created it. */
  by: Id,
})
export type KeyringUnlock = z.infer<typeof KeyringUnlock>

/** Any keyring item except the root. */
export const KeyringEntry = z.discriminatedUnion('t', [KeyringSpace, KeyringUnlock])

export function encodeJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

export function decodeJson<T>(schema: z.ZodType<T>, bytes: Uint8Array): T {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  return schema.parse(JSON.parse(text))
}

export const ErrorCode = {
  badRequest: 'bad_request',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not_found',
  conflict: 'conflict',
  staleEpoch: 'stale_epoch',
  syncRequired: 'sync_required',
  rateLimited: 'rate_limited',
  limitReached: 'limit_reached',
  budgetExceeded: 'budget_exceeded',
  mediaUnavailable: 'media_unavailable',
  storageFull: 'storage_full',
  expired: 'expired',
  internal: 'internal',
} as const
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode]
