import {
  type InvitePreviewContent,
  type MessageContent,
  type Profile,
  type ReactionContent,
  InvitePreviewContent as InvitePreviewSchema,
  MessageContent as MessageContentSchema,
  Profile as ProfileSchema,
  ReactionContent as ReactionContentSchema,
  bytesEqual,
  decodeJson,
  encodeJson,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import {
  CryptoFormatError,
  concat,
  context,
  derive,
  hash,
  mac,
  open,
  randomKey,
  seal,
  signWith,
  verifySignature,
} from './primitives.ts'

/*
 * Every space (guild or direct message) has a list of 32-byte space keys. The newest one
 * encrypts new content; older ones stay so that history remains readable. The space's MLS group
 * hands the list to every device, and each member keeps it in their keyring.
 */

export function createSpaceKey(): string {
  return randomKey()
}

function spaceKey(keys: string[], index: number): Uint8Array {
  const key = keys[index]
  if (!key) throw new CryptoFormatError(`space key ${index} is not available`)
  return fromBase64Url(key)
}

type Purpose = 'name' | 'profile' | 'invite' | 'typing'

function subkey(keys: string[], index: number, purpose: Purpose): Uint8Array {
  return derive(spaceKey(keys, index), `exedra space v2 ${purpose}`)
}

function indexPrefix(index: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, index)
  return out
}

/** Seals with the given key index and stores the index in front of the ciphertext. */
async function sealIndexed(
  keys: string[],
  index: number,
  purpose: Purpose,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Promise<string> {
  const sealed = await seal(subkey(keys, index, purpose), aad, plaintext)
  return toBase64Url(concat([indexPrefix(index), sealed]))
}

async function openIndexed(
  keys: string[],
  purpose: Purpose,
  aad: Uint8Array,
  data: string,
): Promise<Uint8Array> {
  const bytes = fromBase64Url(data)
  if (bytes.length < 5) throw new CryptoFormatError('ciphertext too short')
  const index = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0)
  return open(subkey(keys, index, purpose), aad, bytes.subarray(4))
}

const current = (keys: string[]) => keys.length - 1

// ---------- Names and profiles ----------

export function sealSpaceName(keys: string[], spaceId: string, name: string) {
  return sealIndexed(keys, current(keys), 'name', context('exedra name v2', spaceId), utf8(name))
}

export async function openSpaceName(keys: string[], spaceId: string, data: string) {
  return fromUtf8(await openIndexed(keys, 'name', context('exedra name v2', spaceId), data))
}

export function sealChannelName(keys: string[], spaceId: string, channelId: string, name: string) {
  const aad = context('exedra channel name v2', spaceId, channelId)
  return sealIndexed(keys, current(keys), 'name', aad, utf8(name))
}

export async function openChannelName(
  keys: string[],
  spaceId: string,
  channelId: string,
  data: string,
) {
  const aad = context('exedra channel name v2', spaceId, channelId)
  return fromUtf8(await openIndexed(keys, 'name', aad, data))
}

export function sealProfile(keys: string[], spaceId: string, memberId: string, profile: Profile) {
  const aad = context('exedra profile v2', spaceId, memberId)
  return sealIndexed(keys, current(keys), 'profile', aad, encodeJson(ProfileSchema.parse(profile)))
}

export async function openProfile(
  keys: string[],
  spaceId: string,
  memberId: string,
  data: string,
): Promise<Profile> {
  const aad = context('exedra profile v2', spaceId, memberId)
  return decodeJson(ProfileSchema, await openIndexed(keys, 'profile', aad, data))
}

// ---------- Typing ----------

/** Seals in which channel a member is typing, so that the server only passes it on. */
export function sealTyping(
  keys: string[],
  spaceId: string,
  memberId: string,
  typing: { channelId: string; at: number },
) {
  const aad = context('exedra typing v2', spaceId, memberId)
  const plaintext = utf8(JSON.stringify([typing.channelId, typing.at]))
  return sealIndexed(keys, current(keys), 'typing', aad, plaintext)
}

export async function openTyping(
  keys: string[],
  spaceId: string,
  memberId: string,
  data: string,
): Promise<{ channelId: string; at: number }> {
  const aad = context('exedra typing v2', spaceId, memberId)
  const value: unknown = JSON.parse(fromUtf8(await openIndexed(keys, 'typing', aad, data)))
  if (
    !Array.isArray(value) ||
    typeof value[0] !== 'string' ||
    typeof value[1] !== 'number' ||
    value.length !== 2
  ) {
    throw new CryptoFormatError('malformed typing notice')
  }
  return { channelId: value[0], at: value[1] }
}

// ---------- Messages ----------

export interface MessageContext {
  spaceId: string
  channelId: string
  keyIndex: number
  memberId: string
  mdid: string
  msgId: string
}

function messageAad(c: MessageContext): Uint8Array {
  return context('exedra msg v2', c.spaceId, c.channelId, c.keyIndex, c.memberId, c.mdid, c.msgId)
}

function messageKey(keys: string[], c: MessageContext): Uint8Array {
  return derive(concat([spaceKey(keys, c.keyIndex), utf8(c.msgId)]), 'exedra space v2 message')
}

function parseEnvelope(bytes: Uint8Array): { c: string; s: string } {
  const value: unknown = JSON.parse(fromUtf8(bytes))
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as { c?: unknown }).c !== 'string' ||
    typeof (value as { s?: unknown }).s !== 'string'
  ) {
    throw new CryptoFormatError('malformed message envelope')
  }
  return value as { c: string; s: string }
}

export type Signer = (message: Uint8Array) => Promise<Uint8Array>

/**
 * Encrypts a message with a key derived from the space key and the message id. The sending
 * device signs the content together with all routing fields, so neither the server nor another
 * member can pass it off as someone else's or move it to another channel.
 */
export async function encryptMessage(
  keys: string[],
  c: MessageContext,
  content: MessageContent,
  sign: Signer,
): Promise<string> {
  const json = JSON.stringify(MessageContentSchema.parse(content))
  return sealSigned(messageKey(keys, c), messageAad(c), 'exedra msg sig v2', json, sign)
}

async function sealSigned(
  key: Uint8Array,
  aad: Uint8Array,
  label: string,
  json: string,
  sign: Signer,
): Promise<string> {
  const sig = await sign(context(label, aad, json))
  return toBase64Url(await seal(key, aad, encodeJson({ c: json, s: toBase64Url(sig) })))
}

export interface OpenedMessage {
  content: MessageContent
  /** Checks the signature against the sending device's key. */
  verify: (deviceKey: string | Uint8Array) => boolean
}

export async function decryptMessage(
  keys: string[],
  c: MessageContext,
  data: string,
): Promise<OpenedMessage> {
  const aad = messageAad(c)
  const envelope = parseEnvelope(await open(messageKey(keys, c), aad, fromBase64Url(data)))
  const content = MessageContentSchema.parse(JSON.parse(envelope.c))
  return {
    content,
    verify: (deviceKey) =>
      verifySignature(deviceKey, context('exedra msg sig v2', aad, envelope.c), envelope.s),
  }
}

const REACTION_BLOCK = 512

function reactionAad(c: MessageContext): Uint8Array {
  const { spaceId, channelId, keyIndex, memberId, mdid, msgId } = c
  return context('exedra reaction v2', spaceId, channelId, keyIndex, memberId, mdid, msgId)
}

function reactionKey(keys: string[], c: MessageContext): Uint8Array {
  const secret = concat([spaceKey(keys, c.keyIndex), utf8(c.msgId)])
  return derive(secret, 'exedra space v2 reaction')
}

/**
 * Encrypts what a member reacted to a message with. The context names the message and the member
 * who reacts. Padding hides which emojis and usually also how many.
 */
export async function sealReaction(
  keys: string[],
  c: MessageContext,
  content: ReactionContent,
  sign: Signer,
): Promise<string> {
  const json = JSON.stringify(ReactionContentSchema.parse(content))
  // The envelope holds this text as a JSON string, in which every quote takes one more byte.
  const size = utf8(JSON.stringify(json)).length
  const padded = json + ' '.repeat(Math.ceil(size / REACTION_BLOCK) * REACTION_BLOCK - size)
  return sealSigned(reactionKey(keys, c), reactionAad(c), 'exedra reaction sig v2', padded, sign)
}

export async function openReaction(
  keys: string[],
  c: MessageContext,
  data: string,
): Promise<{ content: ReactionContent; verify: OpenedMessage['verify'] }> {
  const aad = reactionAad(c)
  const envelope = parseEnvelope(await open(reactionKey(keys, c), aad, fromBase64Url(data)))
  return {
    content: ReactionContentSchema.parse(JSON.parse(envelope.c)),
    verify: (deviceKey) =>
      verifySignature(deviceKey, context('exedra reaction sig v2', aad, envelope.c), envelope.s),
  }
}

// ---------- Pseudonyms and member keys ----------

/** A device's pseudonym inside one space. Other devices of the same account can compute it. */
export function deriveMdid(seed: string, spaceId: string, deviceId: string): string {
  return toBase64Url(
    mac(fromBase64Url(seed), context('exedra mdid v2', spaceId, deviceId)).subarray(0, 16),
  )
}

/** Binds the member's mailbox key to their signing key. */
export function signMemberKeys(
  memberPriv: string,
  spaceId: string,
  memberId: string,
  mailboxKey: string,
) {
  return signWith(memberPriv, context('exedra member keys v2', spaceId, memberId, mailboxKey))
}

export function verifyMemberKeys(
  memberPub: string,
  spaceId: string,
  memberId: string,
  mailboxKey: string,
  sig: string,
) {
  return verifySignature(
    memberPub,
    context('exedra member keys v2', spaceId, memberId, mailboxKey),
    sig,
  )
}

/** Certifies a device's signature key with the member key that all of a member's devices share. */
export function certifyDevice(
  memberPriv: string,
  spaceId: string,
  memberId: string,
  mdid: string,
  deviceKey: string,
) {
  return signWith(memberPriv, context('exedra device cert v2', spaceId, memberId, mdid, deviceKey))
}

export function verifyDeviceCert(
  memberPub: string,
  spaceId: string,
  memberId: string,
  mdid: string,
  deviceKey: string,
  cert: string,
) {
  return verifySignature(
    memberPub,
    context('exedra device cert v2', spaceId, memberId, mdid, deviceKey),
    cert,
  )
}

/** The account signs this commitment, so it never learns which space the ticket is used for. */
export function spaceTicketCommitment(spaceId: string, nonce: string): string {
  return toBase64Url(hash(utf8(`exedra-space-ticket:${spaceId}:${nonce}`)))
}

// ---------- Invites and join proofs ----------

export interface InviteParts {
  /** Sent to the server when joining. */
  code: string
  codeHash: string
  /** Stays in the link fragment; decrypts the preview and makes the join proof. */
  key: Uint8Array
}

export function createInviteSecret(): string {
  return randomKey()
}

export function inviteParts(secret: string): InviteParts {
  const raw = fromBase64Url(secret)
  const code = toBase64Url(derive(raw, 'exedra invite code v2'))
  return {
    code,
    codeHash: toBase64Url(hash(fromBase64Url(code))),
    key: derive(raw, 'exedra invite key v2'),
  }
}

export async function sealInvitePreview(
  inviteKey: Uint8Array,
  spaceId: string,
  content: InvitePreviewContent,
) {
  const aad = context('exedra invite preview v2', spaceId)
  return toBase64Url(await seal(inviteKey, aad, encodeJson(InvitePreviewSchema.parse(content))))
}

export async function openInvitePreview(inviteKey: Uint8Array, spaceId: string, data: string) {
  const aad = context('exedra invite preview v2', spaceId)
  return decodeJson(InvitePreviewSchema, await open(inviteKey, aad, fromBase64Url(data)))
}

/** Lets other members check join proofs made with this invite. */
export async function sealInviteKey(
  keys: string[],
  spaceId: string,
  codeHash: string,
  inviteKey: Uint8Array,
) {
  const aad = context('exedra invite key v2', spaceId, codeHash)
  return {
    keyIndex: current(keys),
    data: await sealIndexed(keys, current(keys), 'invite', aad, inviteKey),
  }
}

export function openInviteKey(keys: string[], spaceId: string, codeHash: string, data: string) {
  return openIndexed(keys, 'invite', context('exedra invite key v2', spaceId, codeHash), data)
}

export function inviteProofKey(inviteKey: Uint8Array): Uint8Array {
  return derive(inviteKey, 'exedra invite proof v2')
}

/**
 * Proof that whoever registered this member knew the invite link or the direct-message secret.
 * The server stores it but cannot make one, so it cannot slip its own members into a space.
 */
export function joinProof(
  proofKey: Uint8Array,
  spaceId: string,
  memberId: string,
  signingKey: string,
): string {
  return toBase64Url(mac(proofKey, context('exedra join proof v2', spaceId, memberId, signingKey)))
}

export function checkJoinProof(
  proofKey: Uint8Array,
  spaceId: string,
  memberId: string,
  signingKey: string,
  proof: string,
): boolean {
  try {
    return bytesEqual(
      fromBase64Url(joinProof(proofKey, spaceId, memberId, signingKey)),
      fromBase64Url(proof),
    )
  } catch {
    return false
  }
}
