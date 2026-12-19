import {
  type DmInvite,
  DmInvite as DmInviteSchema,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import { suiteImpl } from './mls.ts'
import { CryptoFormatError, concat, context, signWith, verifySignature } from './primitives.ts'
import type { SigningKeyPair } from './primitives.ts'

/*
 * Mailboxes carry short messages between members of a space that are not meant for the whole
 * group, such as an invitation to a direct message. They are sealed with HPKE to the recipient's
 * X-Wing key (post-quantum hybrid) and signed with the sender's member key.
 */

const MAILBOX_SUITE = 'MLS_256_XWING_AES256GCM_SHA512_Ed25519' as const

export async function createMailboxKey(): Promise<SigningKeyPair> {
  const { hpke } = await suiteImpl(MAILBOX_SUITE)
  const pair = await hpke.generateKeyPair()
  return {
    pub: toBase64Url(await hpke.exportPublicKey(pair.publicKey)),
    priv: toBase64Url(await hpke.exportPrivateKey(pair.privateKey)),
  }
}

export interface MailboxAddress {
  spaceId: string
  to: string
}

const info = (a: MailboxAddress) => context('exedra mailbox v2', a.spaceId, a.to)

export async function sealMailbox(
  address: MailboxAddress,
  recipientKey: string,
  sender: { memberId: string; priv: string },
  invite: DmInvite,
): Promise<string> {
  const { hpke } = await suiteImpl(MAILBOX_SUITE)
  const json = JSON.stringify(DmInviteSchema.parse({ ...invite, from: sender.memberId }))
  const sig = signWith(
    sender.priv,
    context('exedra mailbox sig v2', address.spaceId, address.to, json),
  )
  const plaintext = utf8(JSON.stringify({ c: json, s: sig }))
  const pub = await hpke.importPublicKey(fromBase64Url(recipientKey))
  const { ct, enc } = await hpke.seal(pub, plaintext, info(address))
  const len = new Uint8Array(2)
  new DataView(len.buffer).setUint16(0, enc.length)
  return toBase64Url(concat([len, enc, ct]))
}

export interface OpenedMailbox {
  invite: DmInvite
  verify: (senderKey: string) => boolean
}

export async function openMailbox(
  address: MailboxAddress,
  recipientPriv: string,
  data: string,
): Promise<OpenedMailbox> {
  const { hpke } = await suiteImpl(MAILBOX_SUITE)
  const bytes = fromBase64Url(data)
  if (bytes.length < 2) throw new CryptoFormatError('mailbox item too short')
  const encLen = new DataView(bytes.buffer, bytes.byteOffset, 2).getUint16(0)
  const enc = bytes.subarray(2, 2 + encLen)
  const ct = bytes.subarray(2 + encLen)
  const priv = await hpke.importPrivateKey(fromBase64Url(recipientPriv))
  const plaintext = await hpke.open(priv, enc, ct, info(address))
  const envelope = JSON.parse(fromUtf8(plaintext)) as { c?: unknown; s?: unknown }
  if (typeof envelope.c !== 'string' || typeof envelope.s !== 'string') {
    throw new CryptoFormatError('malformed mailbox envelope')
  }
  const json = envelope.c
  const sig = envelope.s
  const invite = DmInviteSchema.parse(JSON.parse(json))
  return {
    invite,
    verify: (senderKey) =>
      verifySignature(
        senderKey,
        context('exedra mailbox sig v2', address.spaceId, address.to, json),
        sig,
      ),
  }
}
