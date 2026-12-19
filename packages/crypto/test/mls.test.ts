import { describe, expect, it } from 'vitest'
import {
  CIPHERSUITES,
  type CiphersuiteName,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import {
  type DeviceKeys,
  type GroupHandle,
  type StoredKeyPackage,
  commitKeyRotation,
  commitMembershipChanges,
  computeSafetyCode,
  createSpaceGroup,
  createDeviceKeys,
  createKeyPackages,
  deriveDeviceKeys,
  randomKey,
  signWithDevice,
  verifySignature,
  decodeGroup,
  encodeGroup,
  encryptApplication,
  exportCallKey,
  groupEpoch,
  groupIdFor,
  groupMembers,
  joinFromWelcome,
  processIncoming,
} from '../src/index.ts'

interface Device {
  keys: DeviceKeys
  packages: StoredKeyPackage[]
  upload: { data: string }[]
}

async function device(
  memberId: string,
  mdid: string,
  suite: CiphersuiteName,
  derived = false,
): Promise<Device> {
  const keys = derived
    ? deriveDeviceKeys(randomKey(), 'space_00001', `${mdid}-device`, memberId, mdid)
    : await createDeviceKeys(memberId, mdid)
  const kp = await createKeyPackages(keys, suite, 2, false)
  return { keys, packages: kp.stored, upload: kp.upload }
}

function finder(d: Device) {
  return (ref: string) => d.packages.find((p) => p.ref === ref)
}

async function send(group: GroupHandle, text: string) {
  const { data, group: next } = await encryptApplication(group, utf8(text))
  return { data, group: next }
}

async function receive(group: GroupHandle, data: Uint8Array) {
  const result = await processIncoming(group, data)
  if (result.kind !== 'application') throw new Error('expected application message')
  return { text: fromUtf8(result.plaintext), sender: result.sender, group: result.group }
}

for (const suite of CIPHERSUITES) {
  describe(`MLS with ${suite}`, () => {
    const channel = 'space_00001'

    it('adds devices, exchanges messages and survives a state round-trip', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      // Raw derived Ed25519 keys work next to keys from the local WebCrypto.
      const bob2 = await device('user_bob01', 'dev_bob002', suite, true)
      const sig = await signWithDevice(bob2.keys, utf8('m'))
      expect(verifySignature(bob2.keys.signaturePublicKey, utf8('m'), toBase64Url(sig))).toBe(true)

      let aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      const commit = await commitMembershipChanges(
        aliceGroup,
        [
          {
            memberId: 'user_bob01',
            mdid: 'dev_bob001',
            keyPackage: bob.upload[0]!.data,
            signatureKey: bob.keys.signaturePublicKey,
          },
          {
            memberId: 'user_bob01',
            mdid: 'dev_bob002',
            keyPackage: bob2.upload[0]!.data,
            signatureKey: bob2.keys.signaturePublicKey,
          },
        ],
        [],
        fromBase64Url,
      )
      expect(commit.welcome).toBeDefined()
      expect(commit.added).toHaveLength(2)
      aliceGroup = commit.accepted

      const bobJoin = await joinFromWelcome(commit.welcome!, groupIdFor(channel, 0), finder(bob))
      let bobGroup = bobJoin.group
      expect(bobJoin.usedRef).toBe(bob.packages[0]!.ref)
      let bob2Group = (await joinFromWelcome(commit.welcome!, groupIdFor(channel, 0), finder(bob2)))
        .group
      expect(groupEpoch(bobGroup)).toBe(groupEpoch(aliceGroup))

      const m1 = await send(aliceGroup, 'Guten Morgen')
      aliceGroup = m1.group
      const r1 = await receive(bobGroup, m1.data)
      bobGroup = r1.group
      expect(r1.text).toBe('Guten Morgen')
      expect(r1.sender).toEqual({ memberId: 'user_alice', mdid: 'dev_alice1' })

      bobGroup = decodeGroup(encodeGroup(bobGroup))
      const m2 = await send(bobGroup, 'Hallo zurück')
      expect((await receive(aliceGroup, m2.data)).text).toBe('Hallo zurück')
      const r2b = await receive(bob2Group, m1.data)
      bob2Group = r2b.group
      expect(r2b.text).toBe('Guten Morgen')
      expect(
        groupMembers(bob2Group)
          .map((m) => m.mdid)
          .sort(),
      ).toEqual(['dev_alice1', 'dev_bob001', 'dev_bob002'])
    })

    it('rejects a modified ciphertext', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      let aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      const c = await commitMembershipChanges(
        aliceGroup,
        [
          {
            memberId: 'user_bob01',
            mdid: 'dev_bob001',
            keyPackage: bob.upload[0]!.data,
            signatureKey: bob.keys.signaturePublicKey,
          },
        ],
        [],
        fromBase64Url,
      )
      aliceGroup = c.accepted
      const bobGroup = (await joinFromWelcome(c.welcome!, groupIdFor(channel, 0), finder(bob)))
        .group
      const m = await send(aliceGroup, 'vertraulich')
      const tampered = new Uint8Array(m.data)
      tampered[tampered.length - 5]! ^= 0x01
      await expect(processIncoming(bobGroup, tampered)).rejects.toThrow()
    })

    it('rejects a key package that claims a different identity', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const mallory = await device('user_mallo', 'dev_mallo1', suite)
      const aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      await expect(
        commitMembershipChanges(
          aliceGroup,
          [
            {
              memberId: 'user_bob01',
              mdid: 'dev_bob001',
              keyPackage: mallory.upload[0]!.data,
              signatureKey: mallory.keys.signaturePublicKey,
            },
          ],
          [],
          fromBase64Url,
        ),
      ).rejects.toThrow(/identity/)
    })

    it('a removed member cannot read new messages', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      const carol = await device('user_carol', 'dev_carol1', suite)
      let aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      const c1 = await commitMembershipChanges(
        aliceGroup,
        [
          {
            memberId: 'user_bob01',
            mdid: 'dev_bob001',
            keyPackage: bob.upload[0]!.data,
            signatureKey: bob.keys.signaturePublicKey,
          },
          {
            memberId: 'user_carol',
            mdid: 'dev_carol1',
            keyPackage: carol.upload[0]!.data,
            signatureKey: carol.keys.signaturePublicKey,
          },
        ],
        [],
        fromBase64Url,
      )
      aliceGroup = c1.accepted
      let bobGroup = (await joinFromWelcome(c1.welcome!, groupIdFor(channel, 0), finder(bob))).group
      let carolGroup = (await joinFromWelcome(c1.welcome!, groupIdFor(channel, 0), finder(carol)))
        .group

      const c2 = await commitMembershipChanges(aliceGroup, [], ['dev_carol1'], fromBase64Url)
      expect(c2.removed).toEqual([{ memberId: 'user_carol', mdid: 'dev_carol1' }])
      aliceGroup = c2.accepted
      const bobAfter = await processIncoming(bobGroup, c2.commit)
      expect(bobAfter.kind).toBe('commit')
      bobGroup = bobAfter.group
      const carolAfter = await processIncoming(carolGroup, c2.commit)
      expect(carolAfter.kind === 'commit' && carolAfter.removedSelf).toBe(true)
      carolGroup = carolAfter.group

      const secret = await send(aliceGroup, 'nach dem Entfernen')
      expect((await receive(bobGroup, secret.data)).text).toBe('nach dem Entfernen')
      await expect(processIncoming(carolGroup, secret.data)).rejects.toThrow()
    })

    it('a new member cannot read messages from before joining', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      let aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      const old = await send(aliceGroup, 'vor dem Beitritt')
      aliceGroup = old.group
      const c = await commitMembershipChanges(
        aliceGroup,
        [
          {
            memberId: 'user_bob01',
            mdid: 'dev_bob001',
            keyPackage: bob.upload[0]!.data,
            signatureKey: bob.keys.signaturePublicKey,
          },
        ],
        [],
        fromBase64Url,
      )
      const bobGroup = (await joinFromWelcome(c.welcome!, groupIdFor(channel, 0), finder(bob)))
        .group
      await expect(processIncoming(bobGroup, old.data)).rejects.toThrow()
    })

    it('derives the same call key on all devices and a new one after rotation', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      let aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      const c = await commitMembershipChanges(
        aliceGroup,
        [
          {
            memberId: 'user_bob01',
            mdid: 'dev_bob001',
            keyPackage: bob.upload[0]!.data,
            signatureKey: bob.keys.signaturePublicKey,
          },
        ],
        [],
        fromBase64Url,
      )
      aliceGroup = c.accepted
      let bobGroup = (await joinFromWelcome(c.welcome!, groupIdFor(channel, 0), finder(bob))).group

      const aliceSend = await exportCallKey(aliceGroup, 'chan_0001', 'dev_alice1')
      expect(await exportCallKey(bobGroup, 'chan_0001', 'dev_alice1')).toEqual(aliceSend)
      expect(await exportCallKey(bobGroup, 'chan_0001', 'dev_bob001')).not.toEqual(aliceSend)

      const rotation = await commitKeyRotation(aliceGroup)
      aliceGroup = rotation.accepted
      const processed = await processIncoming(bobGroup, rotation.commit)
      bobGroup = processed.group
      const rotated = await exportCallKey(aliceGroup, 'chan_0001', 'dev_alice1')
      expect(rotated).not.toEqual(aliceSend)
      expect(await exportCallKey(bobGroup, 'chan_0001', 'dev_alice1')).toEqual(rotated)
    })

    it('rejects a key package whose signature key differs from the registered one', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      const other = await device('user_bob01', 'dev_bob001', suite)
      const aliceGroup = await createSpaceGroup(alice.keys, channel, 0, suite)
      await expect(
        commitMembershipChanges(
          aliceGroup,
          [
            {
              memberId: 'user_bob01',
              mdid: 'dev_bob001',
              keyPackage: other.upload[0]!.data,
              signatureKey: bob.keys.signaturePublicKey,
            },
          ],
          [],
          fromBase64Url,
        ),
      ).rejects.toThrow(/signature key/)
    })
  })
}

describe('safety code construction', () => {
  it('does not depend on argument order', () => {
    const a = { id: 'aaaaaaaa', keys: [new Uint8Array([1, 2, 3])] }
    const b = { id: 'bbbbbbbb', keys: [new Uint8Array([4, 5, 6]), new Uint8Array([0, 1])] }
    expect(computeSafetyCode(a, b)).toEqual(computeSafetyCode(b, a))
    const b2 = { id: 'bbbbbbbb', keys: [new Uint8Array([0, 1]), new Uint8Array([4, 5, 6])] }
    expect(computeSafetyCode(a, b2)).toEqual(computeSafetyCode(a, b))
  })
})
