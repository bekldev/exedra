import { describe, expect, it } from 'vitest'
import { fromBase64Url, toBase64Url, utf8 } from '@exedra/protocol'
import {
  accountKeys,
  certifyDevice,
  checkJoinProof,
  createAccountKey,
  createDeviceKeys,
  createInviteSecret,
  createMailboxKey,
  createSigningKey,
  createSpaceKey,
  decryptMessage,
  deriveMdid,
  encryptMessage,
  inviteParts,
  inviteProofKey,
  joinProof,
  linkProof,
  memberSafetyCode,
  openChannelName,
  openInviteKey,
  openInvitePreview,
  openLinkTransfer,
  openMailbox,
  openProfile,
  openReaction,
  openSpaceName,
  randomKey,
  deriveDeviceKeys,
  sealChannelName,
  sealTyping,
  openTyping,
  sealInviteKey,
  sealInvitePreview,
  sealLinkTransfer,
  sealMailbox,
  sealProfile,
  sealReaction,
  sealSpaceName,
  signWithDevice,
  unwrapAccountKey,
  verifyDeviceCert,
  wrapAccountKey,
} from '../src/index.ts'

const spaceId = 'space_000001'
const channelId = 'chan_0000001'

async function deviceSigner() {
  const keys = await createDeviceKeys('member_alice', 'mdid_alice1')
  return {
    pub: keys.signaturePublicKey,
    sign: (m: Uint8Array) => signWithDevice(keys, m),
  }
}

describe('account key', () => {
  it('unwraps only with the same PRF output and credential', async () => {
    const ak = createAccountKey()
    const prf = fromBase64Url(randomKey())
    const wrapped = await wrapAccountKey(prf, ak, 'cred-1')
    expect(await unwrapAccountKey(prf, wrapped, 'cred-1')).toEqual(ak)
    await expect(unwrapAccountKey(prf, wrapped, 'cred-2')).rejects.toThrow()
    await expect(unwrapAccountKey(fromBase64Url(randomKey()), wrapped, 'cred-1')).rejects.toThrow()
  })

  it('names keyring items opaquely and binds their content to the item', async () => {
    const keys = accountKeys(createAccountKey())
    const a = keys.itemId('space:abc')
    expect(a).toBe(keys.itemId('space:abc'))
    expect(a).not.toContain('abc')
    expect(accountKeys(createAccountKey()).itemId('space:abc')).not.toBe(a)
    const sealed = await keys.sealItem(a, utf8('geheim'))
    expect(new TextDecoder().decode(await keys.openItem(a, sealed))).toBe('geheim')
    await expect(keys.openItem(keys.itemId('root'), sealed)).rejects.toThrow()
    expect(await keys.openLabel(await keys.sealLabel('Laptop'))).toBe('Laptop')
  })

  it('passes the account key through a link without revealing the secret', async () => {
    const ak = createAccountKey()
    const secret = randomKey()
    const transfer = await sealLinkTransfer(secret, 'account_1', ak)
    expect(await openLinkTransfer(secret, 'account_1', transfer)).toEqual(ak)
    await expect(openLinkTransfer(secret, 'account_2', transfer)).rejects.toThrow()
    expect(linkProof(secret)).not.toBe(secret)
    await expect(openLinkTransfer(linkProof(secret), 'account_1', transfer)).rejects.toThrow()
  })
})

describe('space keys and history', () => {
  it('a member with the key list reads old and new messages', async () => {
    const keys = [createSpaceKey()]
    const device = await deviceSigner()
    const ctx = {
      spaceId,
      channelId,
      keyIndex: 0,
      memberId: 'member_alice',
      mdid: 'mdid_alice1',
      msgId: 'msg_00000001',
    }
    const old = await encryptMessage(
      keys,
      ctx,
      { v: 2, t: 'text', body: 'alt', rev: 0 },
      device.sign,
    )
    keys.push(createSpaceKey())
    const ctx2 = { ...ctx, keyIndex: 1, msgId: 'msg_00000002' }
    const fresh = await encryptMessage(
      keys,
      ctx2,
      { v: 2, t: 'text', body: 'neu', rev: 0 },
      device.sign,
    )

    const later = [...keys]
    const a = await decryptMessage(later, ctx, old)
    expect(a.content.body).toBe('alt')
    expect(a.verify(device.pub)).toBe(true)
    expect((await decryptMessage(later, ctx2, fresh)).content.body).toBe('neu')

    // Someone removed before key 1 existed cannot read the new message.
    await expect(decryptMessage(keys.slice(0, 1), ctx2, fresh)).rejects.toThrow()
  })

  it('rejects a message moved to another channel or attributed to someone else', async () => {
    const keys = [createSpaceKey()]
    const device = await deviceSigner()
    const ctx = {
      spaceId,
      channelId,
      keyIndex: 0,
      memberId: 'member_alice',
      mdid: 'mdid_alice1',
      msgId: 'msg_00000001',
    }
    const data = await encryptMessage(
      keys,
      ctx,
      { v: 2, t: 'text', body: 'x', rev: 0 },
      device.sign,
    )
    await expect(decryptMessage(keys, { ...ctx, channelId: 'chan_other1' }, data)).rejects.toThrow()
    await expect(decryptMessage(keys, { ...ctx, memberId: 'member_bob01' }, data)).rejects.toThrow()
    const other = await deviceSigner()
    expect((await decryptMessage(keys, ctx, data)).verify(other.pub)).toBe(false)
  })

  it('seals reactions to one message and hides which emojis they hold', async () => {
    const keys = [createSpaceKey()]
    const device = await deviceSigner()
    const ctx = {
      spaceId,
      channelId,
      keyIndex: 0,
      memberId: 'member_alice',
      mdid: 'mdid_alice1',
      msgId: 'msg_00000001',
    }
    const react = (emojis: string[]) =>
      sealReaction(keys, ctx, { v: 2, t: 'reaction', emojis }, device.sign)
    const data = await react(['👍'])
    const opened = await openReaction(keys, ctx, data)
    expect(opened.content.emojis).toEqual(['👍'])
    expect(opened.verify(device.pub)).toBe(true)
    expect(opened.verify((await deviceSigner()).pub)).toBe(false)
    const many = ['❤️', '🎉', '👩‍👩‍👧‍👦', '🏴󠁧󠁢󠁥󠁮󠁧󠁿']
    expect((await react(many)).length).toBe(data.length)

    await expect(openReaction(keys, { ...ctx, msgId: 'msg_00000002' }, data)).rejects.toThrow()
    await expect(openReaction(keys, { ...ctx, memberId: 'member_bob01' }, data)).rejects.toThrow()
    // A reaction cannot pass as a message.
    await expect(decryptMessage(keys, ctx, data)).rejects.toThrow()
    await expect(react(['kein Emoji'])).rejects.toThrow()
  })

  it('encrypts names and profiles so they open only in their place', async () => {
    const keys = [createSpaceKey(), createSpaceKey()]
    const name = await sealSpaceName(keys, spaceId, 'Lesekreis')
    expect(await openSpaceName(keys, spaceId, name)).toBe('Lesekreis')
    await expect(openSpaceName(keys, 'space_000002', name)).rejects.toThrow()
    const channel = await sealChannelName(keys, spaceId, channelId, 'allgemeines')
    expect(await openChannelName(keys, spaceId, channelId, channel)).toBe('allgemeines')
    await expect(openChannelName(keys, spaceId, 'chan_other1', channel)).rejects.toThrow()
    const profile = await sealProfile(keys, spaceId, 'member_alice', { v: 2, displayName: 'Ada' })
    expect((await openProfile(keys, spaceId, 'member_alice', profile)).displayName).toBe('Ada')
    await expect(openProfile(keys, spaceId, 'member_bob01', profile)).rejects.toThrow()
  })

  it('seals where someone types, readable only for that member in that space', async () => {
    const keys = [createSpaceKey(), createSpaceKey()]
    const notice = { channelId, at: 1_700_000_000_000 }
    const data = await sealTyping(keys, spaceId, 'member_alice', notice)
    expect(data).not.toContain(channelId)
    expect(await openTyping(keys, spaceId, 'member_alice', data)).toEqual(notice)
    // A server cannot pass it off as someone else's or move it to another space.
    await expect(openTyping(keys, spaceId, 'member_bob01', data)).rejects.toThrow()
    await expect(openTyping(keys, 'space_000002', 'member_alice', data)).rejects.toThrow()
    await expect(openTyping([createSpaceKey()], spaceId, 'member_alice', data)).rejects.toThrow()
  })

  it('derives a different device pseudonym per space', () => {
    const seed = randomKey()
    const a = deriveMdid(seed, 'space_000001', 'device_1')
    expect(a).toBe(deriveMdid(seed, 'space_000001', 'device_1'))
    expect(a).not.toBe(deriveMdid(seed, 'space_000002', 'device_1'))
    expect(a).not.toBe(deriveMdid(randomKey(), 'space_000001', 'device_1'))
  })
})

describe('member keys', () => {
  it('certifies devices and keeps the safety code stable across devices', async () => {
    const alice = createSigningKey()
    const bob = createSigningKey()
    const device = await createDeviceKeys('member_alice', 'mdid_alice1')
    const deviceKey = toBase64Url(device.signaturePublicKey)
    const cert = certifyDevice(alice.priv, spaceId, 'member_alice', 'mdid_alice1', deviceKey)
    expect(
      verifyDeviceCert(alice.pub, spaceId, 'member_alice', 'mdid_alice1', deviceKey, cert),
    ).toBe(true)
    expect(verifyDeviceCert(bob.pub, spaceId, 'member_alice', 'mdid_alice1', deviceKey, cert)).toBe(
      false,
    )
    expect(
      verifyDeviceCert(alice.pub, spaceId, 'member_alice', 'mdid_other', deviceKey, cert),
    ).toBe(false)

    const a = { memberId: 'member_alice', signingKey: alice.pub }
    const b = { memberId: 'member_bob01', signingKey: bob.pub }
    expect(memberSafetyCode(a, b)).toEqual(memberSafetyCode(b, a))
    expect(memberSafetyCode(a, b).groups).toHaveLength(12)
    const swapped = { memberId: 'member_bob01', signingKey: createSigningKey().pub }
    expect(memberSafetyCode(a, swapped).fingerprint).not.toBe(memberSafetyCode(a, b).fingerprint)
  })
})

describe('invites', () => {
  it('keeps the preview key out of what the server sees and checks join proofs', async () => {
    const secret = createInviteSecret()
    const parts = inviteParts(secret)
    expect(parts.code).not.toBe(secret)
    expect(parts.codeHash).not.toBe(parts.code)
    const preview = await sealInvitePreview(parts.key, spaceId, { v: 2, name: 'Lesekreis' })
    expect((await openInvitePreview(inviteParts(secret).key, spaceId, preview)).name).toBe(
      'Lesekreis',
    )

    const keys = [createSpaceKey()]
    const sealed = await sealInviteKey(keys, spaceId, parts.codeHash, parts.key)
    const opened = await openInviteKey(keys, spaceId, parts.codeHash, sealed.data)
    expect(opened).toEqual(parts.key)

    const member = createSigningKey()
    const proof = joinProof(inviteProofKey(parts.key), spaceId, 'member_bob01', member.pub)
    expect(checkJoinProof(inviteProofKey(opened), spaceId, 'member_bob01', member.pub, proof)).toBe(
      true,
    )
    const fake = createSigningKey()
    expect(checkJoinProof(inviteProofKey(opened), spaceId, 'member_bob01', fake.pub, proof)).toBe(
      false,
    )
  })
})

describe('mailbox', () => {
  it('seals a direct-message invite to one member and lets them check the sender', async () => {
    const recipient = await createMailboxKey()
    const sender = createSigningKey()
    const address = { spaceId, to: 'member_bob01' }
    const invite = {
      v: 2 as const,
      t: 'dm_invite' as const,
      spaceId: 'space_dm0001',
      joinSecret: randomKey(),
      proofKey: randomKey(),
      peerMemberId: 'member_dmali',
      peerKey: createSigningKey().pub,
      from: 'member_alice',
    }
    const data = await sealMailbox(
      address,
      recipient.pub,
      { memberId: 'member_alice', priv: sender.priv },
      invite,
    )
    const opened = await openMailbox(address, recipient.priv, data)
    expect(opened.invite).toEqual(invite)
    expect(opened.verify(sender.pub)).toBe(true)
    expect(opened.verify(createSigningKey().pub)).toBe(false)
    await expect(
      openMailbox({ spaceId, to: 'member_carol' }, recipient.priv, data),
    ).rejects.toThrow()
    const other = await createMailboxKey()
    await expect(openMailbox(address, other.priv, data)).rejects.toThrow()
  })
})

describe('derived device keys', () => {
  it('are stable per account, space and device and differ otherwise', () => {
    const seed = randomKey()
    const a = deriveDeviceKeys(seed, 'space_1', 'device_1', 'm', 'd')
    const again = deriveDeviceKeys(seed, 'space_1', 'device_1', 'm', 'd')
    expect(toBase64Url(a.signaturePublicKey)).toBe(toBase64Url(again.signaturePublicKey))
    const other = deriveDeviceKeys(seed, 'space_2', 'device_1', 'm', 'd')
    expect(toBase64Url(other.signaturePublicKey)).not.toBe(toBase64Url(a.signaturePublicKey))
  })
})
