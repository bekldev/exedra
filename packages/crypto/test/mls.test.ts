import { describe, expect, it } from 'vitest'
import { CIPHERSUITES, type CiphersuiteName, fromBase64Url, utf8, fromUtf8 } from '@exedra/protocol'
import {
  type DeviceKeys,
  type GroupHandle,
  type StoredKeyPackage,
  commitKeyRotation,
  commitMembershipChanges,
  computeSafetyCode,
  createChannelGroup,
  createDeviceKeys,
  createKeyPackages,
  decodeGroup,
  encodeGroup,
  encryptApplication,
  exportCallKey,
  groupEpoch,
  groupIdFor,
  groupMembers,
  joinFromWelcome,
  processIncoming,
  safetyCodeFromGroup,
} from '../src/index.ts'

interface Device {
  keys: DeviceKeys
  packages: StoredKeyPackage[]
  upload: { data: string }[]
}

async function device(userId: string, deviceId: string, suite: CiphersuiteName): Promise<Device> {
  const keys = await createDeviceKeys(userId, deviceId)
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
    const channel = 'channel_0001'

    it('adds devices, exchanges messages and survives a state round-trip', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      const bob2 = await device('user_bob01', 'dev_bob002', suite)

      let aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      const commit = await commitMembershipChanges(
        aliceGroup,
        [
          { userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: bob.upload[0]!.data },
          { userId: 'user_bob01', deviceId: 'dev_bob002', keyPackage: bob2.upload[0]!.data },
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
      expect(r1.sender).toEqual({ userId: 'user_alice', deviceId: 'dev_alice1' })

      bobGroup = decodeGroup(encodeGroup(bobGroup))
      const m2 = await send(bobGroup, 'Hallo zurück')
      expect((await receive(aliceGroup, m2.data)).text).toBe('Hallo zurück')
      const r2b = await receive(bob2Group, m1.data)
      bob2Group = r2b.group
      expect(r2b.text).toBe('Guten Morgen')
      expect(
        groupMembers(bob2Group)
          .map((m) => m.deviceId)
          .sort(),
      ).toEqual(['dev_alice1', 'dev_bob001', 'dev_bob002'])
    })

    it('rejects a modified ciphertext', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      let aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      const c = await commitMembershipChanges(
        aliceGroup,
        [{ userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: bob.upload[0]!.data }],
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
      const aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      await expect(
        commitMembershipChanges(
          aliceGroup,
          [{ userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: mallory.upload[0]!.data }],
          [],
          fromBase64Url,
        ),
      ).rejects.toThrow(/identity/)
    })

    it('a removed member cannot read new messages', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      const carol = await device('user_carol', 'dev_carol1', suite)
      let aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      const c1 = await commitMembershipChanges(
        aliceGroup,
        [
          { userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: bob.upload[0]!.data },
          { userId: 'user_carol', deviceId: 'dev_carol1', keyPackage: carol.upload[0]!.data },
        ],
        [],
        fromBase64Url,
      )
      aliceGroup = c1.accepted
      let bobGroup = (await joinFromWelcome(c1.welcome!, groupIdFor(channel, 0), finder(bob))).group
      let carolGroup = (await joinFromWelcome(c1.welcome!, groupIdFor(channel, 0), finder(carol)))
        .group

      const c2 = await commitMembershipChanges(aliceGroup, [], ['dev_carol1'], fromBase64Url)
      expect(c2.removed).toEqual([{ userId: 'user_carol', deviceId: 'dev_carol1' }])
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
      let aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      const old = await send(aliceGroup, 'vor dem Beitritt')
      aliceGroup = old.group
      const c = await commitMembershipChanges(
        aliceGroup,
        [{ userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: bob.upload[0]!.data }],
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
      let aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      const c = await commitMembershipChanges(
        aliceGroup,
        [{ userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: bob.upload[0]!.data }],
        [],
        fromBase64Url,
      )
      aliceGroup = c.accepted
      let bobGroup = (await joinFromWelcome(c.welcome!, groupIdFor(channel, 0), finder(bob))).group

      const aliceSend = await exportCallKey(aliceGroup, 'dev_alice1')
      expect(await exportCallKey(bobGroup, 'dev_alice1')).toEqual(aliceSend)
      expect(await exportCallKey(bobGroup, 'dev_bob001')).not.toEqual(aliceSend)

      const rotation = await commitKeyRotation(aliceGroup)
      aliceGroup = rotation.accepted
      const processed = await processIncoming(bobGroup, rotation.commit)
      bobGroup = processed.group
      const rotated = await exportCallKey(aliceGroup, 'dev_alice1')
      expect(rotated).not.toEqual(aliceSend)
      expect(await exportCallKey(bobGroup, 'dev_alice1')).toEqual(rotated)
    })

    it('computes a symmetric safety code that changes when a device is added', async () => {
      const alice = await device('user_alice', 'dev_alice1', suite)
      const bob = await device('user_bob01', 'dev_bob001', suite)
      const bob2 = await device('user_bob01', 'dev_bob002', suite)
      let aliceGroup = await createChannelGroup(alice.keys, channel, 0, suite)
      const c = await commitMembershipChanges(
        aliceGroup,
        [{ userId: 'user_bob01', deviceId: 'dev_bob001', keyPackage: bob.upload[0]!.data }],
        [],
        fromBase64Url,
      )
      aliceGroup = c.accepted
      const bobGroup = (await joinFromWelcome(c.welcome!, groupIdFor(channel, 0), finder(bob)))
        .group
      const fromAlice = safetyCodeFromGroup(aliceGroup, 'user_alice', 'user_bob01')!
      const fromBob = safetyCodeFromGroup(bobGroup, 'user_bob01', 'user_alice')!
      expect(fromAlice.groups).toHaveLength(12)
      expect(fromAlice.groups.every((g) => /^\d{5}$/.test(g))).toBe(true)
      expect(fromBob).toEqual(fromAlice)

      const c2 = await commitMembershipChanges(
        aliceGroup,
        [{ userId: 'user_bob01', deviceId: 'dev_bob002', keyPackage: bob2.upload[0]!.data }],
        [],
        fromBase64Url,
      )
      const after = safetyCodeFromGroup(c2.accepted, 'user_alice', 'user_bob01')!
      expect(after.fingerprint).not.toBe(fromAlice.fingerprint)
    })
  })
}

describe('safety code construction', () => {
  it('does not depend on argument order', () => {
    const a = { userId: 'aaaaaaaa', keys: [new Uint8Array([1, 2, 3])] }
    const b = { userId: 'bbbbbbbb', keys: [new Uint8Array([4, 5, 6]), new Uint8Array([0, 1])] }
    expect(computeSafetyCode(a, b)).toEqual(computeSafetyCode(b, a))
    const b2 = { userId: 'bbbbbbbb', keys: [new Uint8Array([0, 1]), new Uint8Array([4, 5, 6])] }
    expect(computeSafetyCode(a, b2)).toEqual(computeSafetyCode(a, b))
  })
})
