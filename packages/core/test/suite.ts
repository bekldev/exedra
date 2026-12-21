import { describe, expect, it } from 'vitest'
import {
  FILE_CHUNK_BYTES,
  LIMITS,
  type AccountResponse,
  type HandshakeItem,
  type KeyringItem,
  type MailboxItem,
  type ChangesPage,
  type MessagesPage,
  type MlsStatus,
  type SessionStarted,
  type SpaceEvent,
  type SpaceSnapshot,
  type StoredMessage,
  type SyncResponse,
  type WelcomeItem,
  fromBase64Url,
  randomId,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import type { ServerEvent } from '../src/index.ts'
import { fakeAuthenticationResponse, fakeRegistrationResponse, pushesTo } from './fakes.ts'

export { createFakeMedia, TEST_CONFIG, createFakePush, createFakeVerifier } from './fakes.ts'

export interface TestSocket {
  next(predicate: (e: ServerEvent) => boolean, timeoutMs?: number): Promise<ServerEvent>
  send(data: unknown): void
  close(): void
}

/** What a core test needs from an adapter: HTTP and WebSockets against a fresh server. */
export interface Harness {
  origin: string
  fetch(
    path: string,
    init: {
      method?: string
      body?: unknown
      cookie?: string
      ip: string
      origin?: string
      headers?: Record<string, string>
    },
  ): Promise<Response>
  socket(path: string, cookie: string, ip: string): Promise<TestSocket>
}

/** Objects travel as JSON, bytes as they are. */
export function encodeBody(body: unknown): string | Uint8Array<ArrayBuffer> | undefined {
  if (body === undefined) return undefined
  return body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body)
}

class ApiFailure extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`${status} ${code}`)
    this.status = status
    this.code = code
  }
}

const SUITE = 'MLS_256_XWING_AES256GCM_SHA512_Ed25519'
const COOKIE = '__Secure-exedra_session'
let ipCounter = 1

const opaque = (text: string) => toBase64Url(utf8(text))
const secret = () => randomId(32)

async function sha256(bytes: Uint8Array): Promise<string> {
  return toBase64Url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)),
  )
}

const hashSecret = (s: string) => sha256(fromBase64Url(s))

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text()
  const data = text ? (JSON.parse(text) as unknown) : undefined
  if (!res.ok) {
    throw new ApiFailure(res.status, (data as { error?: string } | undefined)?.error ?? '')
  }
  return data as T
}

class Client {
  cookie = ''
  accountId = ''
  deviceId = ''
  credentialId = ''
  readonly ip = `10.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}.1`

  readonly h: Harness

  constructor(h: Harness) {
    this.h = h
  }

  /** Behaves like a browser: the session cookie only goes to account paths. */
  async raw(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    const res = await this.h.fetch(`/api/v2${path}`, {
      method,
      body,
      cookie: path.startsWith('/account') ? this.cookie : '',
      ip: this.ip,
      ...(headers ? { headers } : {}),
    })
    const setCookie = res.headers.get('Set-Cookie')
    if (setCookie) {
      expect(setCookie).toContain('Path=/api/v2/account')
      const value = new RegExp(`${COOKIE}=([^;]*)`).exec(setCookie)?.[1] ?? ''
      this.cookie = value ? `${COOKIE}=${value}` : ''
    }
    return res
  }

  async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    return parse<T>(await this.raw(method, path, body))
  }

  async register(): Promise<this> {
    const { token, options } = await this.api<{ token: string; options: { challenge: string } }>(
      'POST',
      '/account/register/options',
      { passkeyName: 'Test' },
    )
    this.credentialId = randomId()
    const res = await this.api<SessionStarted>('POST', '/account/register/verify', {
      token,
      response: fakeRegistrationResponse(options.challenge, this.credentialId),
      deviceLabel: opaque('sealed label'),
      wrappedKey: opaque('wrapped account key'),
      keyring: [{ id: randomId(), data: opaque('sealed root item') }],
    })
    this.accountId = res.accountId
    this.deviceId = res.deviceId
    return this
  }

  async login(keepDevice: boolean): Promise<SessionStarted> {
    const { token, options } = await this.api<{ token: string; options: { challenge: string } }>(
      'POST',
      '/account/login/options',
      {},
    )
    const res = await this.api<SessionStarted>('POST', '/account/login/verify', {
      token,
      response: fakeAuthenticationResponse(options.challenge, this.credentialId, this.accountId),
      ...(keepDevice ? { deviceId: this.deviceId } : {}),
    })
    this.deviceId = res.deviceId
    return res
  }

  async ticket(spaceId: string): Promise<{ ticket: string; nonce: string }> {
    const nonce = secret()
    const commitment = await sha256(utf8(`exedra-space-ticket:${spaceId}:${nonce}`))
    const { ticket } = await this.api<{ ticket: string }>('POST', '/account/space-tickets', {
      commitment,
    })
    return { ticket, nonce }
  }

  socket(path: string): Promise<TestSocket> {
    return this.h.socket(`/api/v2${path}`, path.startsWith('/account') ? this.cookie : '', this.ip)
  }
}

function deviceRegistration(mdid = randomId()) {
  return {
    mdid,
    signatureKey: opaque(`sig-${mdid}`),
    cert: opaque(`cert-${mdid}`),
    keyPackages: [
      { ciphersuite: SUITE, data: opaque(`kp-${mdid}-0`), lastResort: false },
      { ciphersuite: SUITE, data: opaque(`kp-${mdid}-1`), lastResort: true },
    ],
  }
}

async function memberRegistration(memberSecret: string, memberId = randomId()) {
  return {
    memberId,
    secretHash: await hashSecret(memberSecret),
    signingKey: opaque(`member-${memberId}`),
    mailboxKey: opaque(`mailbox-${memberId}`),
    keySig: opaque(`keysig-${memberId}`),
  }
}

/** One device of one member in one space, talking with a member token. */
class Member {
  token = ''
  readonly client: Client
  readonly spaceId: string
  readonly memberId: string
  readonly mdid: string
  memberSecret: string

  constructor(client: Client, spaceId: string, memberId: string, mdid: string, s: string) {
    this.client = client
    this.spaceId = spaceId
    this.memberId = memberId
    this.mdid = mdid
    this.memberSecret = s
  }

  async auth(): Promise<this> {
    const res = await this.client.api<{ token: string }>('POST', `/s/${this.spaceId}/auth`, {
      memberId: this.memberId,
      secret: this.memberSecret,
      mdid: this.mdid,
    })
    this.token = res.token
    return this
  }

  async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.client.raw(method, `/s/${this.spaceId}${path}`, body, {
      Authorization: `Bearer ${this.token}`,
    })
    return parse<T>(res)
  }

  snapshot(): Promise<SpaceSnapshot> {
    return this.api<SpaceSnapshot>('GET', '')
  }

  socket(): Promise<TestSocket> {
    return this.client.socket(`/s/${this.spaceId}/ws?token=${this.token}`)
  }
}

async function expectFailure(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ApiFailure)
    expect((err as ApiFailure).code).toBe(code)
    return
  }
  throw new Error(`expected failure ${code}`)
}

async function createSpace(
  client: Client,
  kind: 'guild' | 'dm' = 'guild',
  extra: Record<string, unknown> = {},
) {
  const spaceId = randomId()
  const memberSecret = secret()
  const member = await memberRegistration(memberSecret)
  const device = deviceRegistration()
  const channelId = randomId()
  await client.api('POST', `/s/${spaceId}`, {
    ...(await client.ticket(spaceId)),
    ciphersuite: SUITE,
    kind,
    ...(kind === 'guild' ? { name: opaque('sealed name') } : {}),
    member,
    device,
    channels: [{ id: channelId, kind: 'text', name: opaque('sealed channel') }],
    ...extra,
  })
  const owner = await new Member(client, spaceId, member.memberId, device.mdid, memberSecret).auth()
  return { owner, spaceId, channelId }
}

async function createInvite(owner: Member) {
  const code = secret()
  await owner.api('POST', '/invites', {
    codeHash: await hashSecret(code),
    ttlSeconds: 3600,
    preview: opaque('sealed preview'),
    sealedKey: { keyIndex: 0, data: opaque('sealed invite key') },
  })
  return code
}

async function joinSpace(client: Client, spaceId: string, code: string): Promise<Member> {
  const memberSecret = secret()
  const member = await memberRegistration(memberSecret)
  const device = deviceRegistration()
  await client.api('POST', `/s/${spaceId}/invites/${code}`, {
    ...(await client.ticket(spaceId)),
    member,
    device,
    proof: secret(),
  })
  return new Member(client, spaceId, member.memberId, device.mdid, memberSecret).auth()
}

async function guildWith(h: Harness, count: number) {
  const clients = await Promise.all(Array.from({ length: count }, () => new Client(h).register()))
  const { owner, spaceId, channelId } = await createSpace(clients[0]!)
  const members = [owner]
  if (count > 1) {
    const code = await createInvite(owner)
    for (const c of clients.slice(1)) members.push(await joinSpace(c, spaceId, code))
  }
  return { clients, members, spaceId, channelId }
}

/** Adds every pending device with stand-in MLS data, as a member's client would. */
async function commitPending(by: Member, opts: { rotate?: boolean } = {}) {
  const sync = await by.api<SyncResponse>('POST', '/sync')
  const rotate = opts.rotate ?? (sync.rotationNeeded || sync.removes.length > 0)
  return by.api<{ seq: number; epoch: number }>('POST', '/commit', {
    generation: sync.generation,
    epoch: sync.epoch,
    commit: opaque(`commit-${sync.epoch}`),
    ...(sync.adds.length > 0 ? { welcome: opaque(`welcome-${sync.epoch}`) } : {}),
    handover: opaque(`handover-${sync.epoch}`),
    keyIndex: rotate ? sync.keyIndex + 1 : sync.keyIndex,
    added: sync.adds.map((a) => a.mdid),
    removed: sync.removes.map((r) => r.mdid),
  })
}

function send(m: Member, channelId: string, keyIndex: number, text: string) {
  return m.api<StoredMessage>('POST', `/c/${channelId}/messages`, {
    keyIndex,
    msgId: randomId(),
    data: opaque(text),
  })
}

export function defineCoreSuite(name: string, setup: () => Promise<Harness>): void {
  describe(`core against ${name}`, () => {
    it('registers with a passkey, signs in again and rejects anonymous access', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const account = await alice.api<AccountResponse>('GET', '/account')
      expect(account.devices).toHaveLength(1)
      expect(account.devices[0]!.label).toBe(opaque('sealed label'))
      expect(account.wrappedKey).toBe(opaque('wrapped account key'))
      expect(Object.keys(account).sort()).toEqual([
        'accountId',
        'deviceId',
        'deviceKey',
        'devices',
        'keyEpoch',
        'keyStale',
        'passkeys',
        'pushKey',
        'recoveryKey',
        'wrappedKey',
      ])

      await expectFailure(new Client(h).api('GET', '/account'), 'unauthorized')

      await alice.api('POST', '/account/logout')
      await expectFailure(alice.api('GET', '/account'), 'unauthorized')
      const firstDevice = alice.deviceId
      const again = await alice.login(true)
      expect(again).toMatchObject({ newDevice: false, wrappedKey: opaque('wrapped account key') })
      expect(alice.deviceId).toBe(firstDevice)

      // A synced passkey in a fresh browser becomes a device of its own and gets the wrapped key.
      const fresh = await alice.login(false)
      expect(fresh.newDevice).toBe(true)
      expect(fresh.wrappedKey).toBe(opaque('wrapped account key'))
      await alice.api('PUT', '/account/device-label', { label: opaque('phone') })
      const devices = (await alice.api<AccountResponse>('GET', '/account')).devices
      expect(devices.map((d) => d.label)).toEqual([opaque('sealed label'), opaque('phone')])
    })

    it('keeps the sealed recovery key for signed-in sessions only', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const stored = async () => (await alice.api<AccountResponse>('GET', '/account')).recoveryKey
      const path = '/account/unlock/recovery'
      const id = randomId()
      const put = (by: Client, data: string, version: number, epoch = 0) =>
        by.api('PUT', path, { epoch, data, item: { id, version, data: opaque('unlock item') } })
      expect(await stored()).toBeNull()
      await expectFailure(put(new Client(h), opaque('x'), 0), 'unauthorized')
      await expectFailure(put(alice, '', 0), 'bad_request')

      await put(alice, opaque('first'), 0)
      await put(alice, opaque('second'), 1)
      await expectFailure(put(alice, opaque('lost'), 1), 'conflict')
      await expectFailure(put(alice, opaque('wrong key'), 2, 1), 'conflict')
      expect(await stored()).toBe(opaque('second'))

      // Signing in alone does not return it, and every device of the account can fetch it.
      const fresh = await alice.login(false)
      expect(fresh).not.toHaveProperty('recoveryKey')
      expect(await stored()).toBe(opaque('second'))

      await alice.api('DELETE', path)
      expect(await stored()).toBeNull()
    })

    it('renews the account key in one step after a device was removed', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const account = () => alice.api<AccountResponse>('GET', '/account')
      const ring = () =>
        alice.api<{ epoch: number; items: KeyringItem[] }>('GET', '/account/keyring')
      const unlock = (kind: string, data: string, epoch = 0) =>
        alice.api('PUT', `/account/unlock/${kind}`, {
          epoch,
          data: opaque(data),
          item: { id: randomId(), version: 0, data: opaque('unlock item') },
        })
      const firstDevice = alice.deviceId
      await unlock('device', 'copy for the first device')
      const firstCookie = alice.cookie
      await alice.login(false)
      const secondDevice = alice.deviceId
      await unlock('device', 'copy for the second device')
      await unlock('recovery', 'copy for the code')
      await expectFailure(unlock('something', 'x'), 'not_found')
      alice.cookie = firstCookie
      alice.deviceId = firstDevice
      const linkProof = secret()
      const link = await alice.api<{ linkId: string }>('POST', '/account/links', {
        epoch: 0,
        proofHash: await hashSecret(linkProof),
        transfer: opaque('old account key'),
      })

      const before = await account()
      expect(before).toMatchObject({
        keyEpoch: 0,
        keyStale: false,
        deviceKey: opaque('copy for the first device'),
        passkeys: [alice.credentialId],
      })
      await alice.api('DELETE', `/account/devices/${secondDevice}`)
      expect(await account()).toMatchObject({ keyEpoch: 0, keyStale: true })

      const { items } = await ring()
      const newItem = { id: randomId(), data: opaque('resealed root') }
      const request = {
        epoch: 0,
        seen: items.map(({ id, version }) => ({ id, version })),
        items: [newItem],
        labels: [{ id: firstDevice, label: opaque('resealed label') }],
        devices: [
          { id: firstDevice, data: opaque('new copy') },
          { id: secondDevice, data: opaque('must not be stored') },
        ],
        passkeys: [{ id: alice.credentialId, data: opaque('new passkey copy') }],
        recovery: opaque('new copy for the code'),
      }
      const renew = (change: object) =>
        alice.api<{ epoch: number }>('POST', '/account/renew-key', { ...request, ...change })
      await expectFailure(renew({ epoch: 1 }), 'conflict')
      await expectFailure(renew({ seen: request.seen.slice(1) }), 'conflict')
      const outdated = request.seen.map((s, i) => (i === 0 ? { ...s, version: s.version + 1 } : s))
      await expectFailure(renew({ seen: outdated }), 'conflict')
      await expectFailure(
        renew({ items: [newItem, { ...newItem, data: opaque('twice') }] }),
        'conflict',
      )
      // A refused renewal leaves everything as it was.
      expect((await ring()).items).toEqual(items)
      expect(await account()).toMatchObject({ keyEpoch: 0, keyStale: true })

      expect(await renew({})).toEqual({ epoch: 1 })
      expect(await ring()).toEqual({ epoch: 1, items: [{ ...newItem, version: 1 }] })
      const after = await account()
      expect(after).toMatchObject({
        keyEpoch: 1,
        keyStale: false,
        wrappedKey: opaque('new passkey copy'),
        deviceKey: opaque('new copy'),
        recoveryKey: opaque('new copy for the code'),
      })
      expect(after.devices.map((d) => d.label)).toEqual([opaque('resealed label')])

      // Nothing sealed with the old key gets in any more, and old links hand nothing over.
      const path = `/account/keyring/${newItem.id}`
      await expectFailure(
        alice.api('PUT', path, { epoch: 0, version: 1, data: opaque('old') }),
        'conflict',
      )
      await expectFailure(alice.api('DELETE', `${path}?epoch=0`), 'conflict')
      await expectFailure(unlock('device', 'old'), 'conflict')
      await expectFailure(
        alice.api('POST', `/account/links/${link.linkId}/claim`, { proof: linkProof }),
        'not_found',
      )
      await expectFailure(renew({}), 'conflict')

      // A recovery code that was removed does not come back with a renewal.
      await alice.api('DELETE', '/account/unlock/recovery')
      const seen = [{ id: newItem.id, version: 1 }]
      expect(await renew({ epoch: 1, seen })).toEqual({ epoch: 2 })
      expect((await account()).recoveryKey).toBeNull()
    })

    it('rejects cross-site requests, invalid input and cookies outside the account path', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const foreign = await h.fetch('/api/v2/account/keyring/abcdefghijkl', {
        method: 'PUT',
        body: { epoch: 0, version: 0, data: opaque('x') },
        cookie: alice.cookie,
        ip: alice.ip,
        origin: 'https://evil.example',
      })
      expect(foreign.status).toBe(403)
      await expectFailure(
        alice.api('PUT', '/account/keyring/abcdefghijkl', {
          epoch: 0,
          version: 0,
          data: 'not base64!',
        }),
        'bad_request',
      )
      // The session cookie alone does not open a space.
      const { spaceId } = await createSpace(alice)
      const res = await h.fetch(`/api/v2/s/${spaceId}`, { cookie: alice.cookie, ip: alice.ip })
      expect(res.status).toBe(401)
    })

    it('stores keyring items with optimistic concurrency', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const itemId = randomId()
      const first = await alice.api<{ version: number }>('PUT', `/account/keyring/${itemId}`, {
        epoch: 0,
        version: 0,
        data: opaque('v1'),
      })
      expect(first.version).toBe(1)
      await expectFailure(
        alice.api('PUT', `/account/keyring/${itemId}`, {
          epoch: 0,
          version: 0,
          data: opaque('lost'),
        }),
        'conflict',
      )
      await alice.api('PUT', `/account/keyring/${itemId}`, {
        epoch: 0,
        version: 1,
        data: opaque('v2'),
      })
      let ring = await alice.api<{ items: KeyringItem[] }>('GET', '/account/keyring')
      expect(ring.items.find((i) => i.id === itemId)).toEqual({
        id: itemId,
        version: 2,
        data: opaque('v2'),
      })
      expect(ring.items).toHaveLength(2)
      await alice.api('DELETE', `/account/keyring/${itemId}?epoch=0`)
      ring = await alice.api<{ items: KeyringItem[] }>('GET', '/account/keyring')
      expect(ring.items).toHaveLength(1)
    })

    it('creates spaces only with a ticket for that space and issues member tokens', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const spaceId = randomId()
      const otherTicket = await alice.ticket(randomId())
      const body = {
        ciphersuite: SUITE,
        kind: 'guild',
        name: opaque('n'),
        member: await memberRegistration(secret()),
        device: deviceRegistration(),
        channels: [{ id: randomId(), kind: 'text' }],
      }
      await expectFailure(
        alice.api('POST', `/s/${spaceId}`, { ...otherTicket, ...body }),
        'unauthorized',
      )
      await expectFailure(
        alice.api('POST', `/s/${spaceId}`, { ticket: 'forged.ticket', nonce: secret(), ...body }),
        'unauthorized',
      )

      const { owner, spaceId: created } = await createSpace(alice)
      const snap = await owner.snapshot()
      expect(snap).toMatchObject({ spaceId: created, kind: 'guild', myMemberId: owner.memberId })
      expect(snap.mls).toMatchObject({ generation: 0, epoch: 0, keyIndex: 0, inGroup: true })
      await expectFailure(
        alice.api('POST', `/s/${created}/auth`, {
          memberId: owner.memberId,
          secret: secret(),
          mdid: owner.mdid,
        }),
        'unauthorized',
      )
      // A token for one space does not open another.
      const second = await createSpace(alice)
      const res = await alice.raw('GET', `/s/${second.spaceId}`, undefined, {
        Authorization: `Bearer ${owner.token}`,
      })
      expect(res.status).toBe(401)
    })

    it('enforces roles for channels, invites and removal', async () => {
      const h = await setup()
      const { members } = await guildWith(h, 3)
      const [owner, bea, carl] = members as [Member, Member, Member]
      const newChannel = { id: randomId(), kind: 'voice', name: opaque('sealed') }

      await expectFailure(bea.api('POST', '/channels', newChannel), 'forbidden')
      await expectFailure(createInvite(bea), 'forbidden')
      await owner.api('PATCH', `/members/${bea.memberId}`, { role: 'admin' })
      await bea.api('POST', '/channels', newChannel)
      await bea.api('PATCH', `/channels/${newChannel.id}`, { name: opaque('renamed') })
      let snap = await carl.snapshot()
      expect(snap.channels.find((c) => c.id === newChannel.id)?.name).toBe(opaque('renamed'))
      expect(snap.members.find((m) => m.memberId === bea.memberId)?.role).toBe('admin')

      await expectFailure(bea.api('DELETE', `/members/${owner.memberId}`), 'forbidden')
      await expectFailure(carl.api('DELETE', `/members/${bea.memberId}`), 'forbidden')
      await bea.api('DELETE', `/members/${carl.memberId}`)
      await expectFailure(carl.snapshot(), 'forbidden')
      await expectFailure(carl.auth(), 'unauthorized')

      snap = await owner.snapshot()
      const former = snap.members.find((m) => m.memberId === carl.memberId)
      expect(former).toMatchObject({ left: true })
      expect(former!.devices.every((d) => d.removed)).toBe(true)
      expect(snap.mls.rotationNeeded).toBe(true)

      await bea.api('DELETE', `/channels/${newChannel.id}`)
      expect((await owner.snapshot()).channels).toHaveLength(1)
    })

    it('previews invites without revealing the name and lets members leave', async () => {
      const h = await setup()
      const { members, spaceId } = await guildWith(h, 2)
      const [owner, bea] = members as [Member, Member]
      const stranger = await new Client(h).register()
      await expectFailure(joinSpace(stranger, spaceId, secret()), 'not_found')
      const code = await createInvite(owner)
      const preview = await stranger.api<{ preview: string; memberCount: number }>(
        'GET',
        `/s/${spaceId}/invites/${code}`,
      )
      expect(preview).toMatchObject({ preview: opaque('sealed preview'), memberCount: 2 })
      const joined = await joinSpace(stranger, spaceId, code)
      const snap = await owner.snapshot()
      expect(snap.members.find((m) => m.memberId === joined.memberId)?.join).toMatchObject({
        invite: await hashSecret(code),
      })
      expect(snap.invites).toHaveLength(2)

      await bea.api('POST', '/leave')
      const after = await owner.snapshot()
      expect(after.members.filter((m) => !m.left)).toHaveLength(2)
    })

    it('orders MLS handshakes and hands the space keys to new devices', async () => {
      const h = await setup()
      const { members } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]

      expect((await bob.snapshot()).mls.inGroup).toBe(false)
      await expectFailure(bob.api('POST', '/sync'), 'sync_required')
      const sync = await alice.api<SyncResponse>('POST', '/sync')
      expect(sync.adds).toEqual([
        { memberId: bob.memberId, mdid: bob.mdid, keyPackage: opaque(`kp-${bob.mdid}-0`) },
      ])
      const base = {
        generation: sync.generation,
        commit: opaque('c'),
        welcome: opaque('w'),
        handover: opaque('h'),
        removed: [],
      }
      await expectFailure(
        alice.api('POST', '/commit', { ...base, epoch: 5, keyIndex: 0, added: [bob.mdid] }),
        'stale_epoch',
      )
      await expectFailure(
        alice.api('POST', '/commit', { ...base, epoch: 0, keyIndex: 0, added: [randomId()] }),
        'bad_request',
      )
      await expectFailure(
        alice.api('POST', '/commit', { ...base, epoch: 0, keyIndex: 3, added: [bob.mdid] }),
        'bad_request',
      )
      const committed = await alice.api<{ seq: number; epoch: number }>('POST', '/commit', {
        ...base,
        epoch: 0,
        keyIndex: 0,
        commit: opaque('commit-1'),
        welcome: opaque('welcome-1'),
        handover: opaque('handover-1'),
        added: [bob.mdid],
      })
      expect(committed.epoch).toBe(1)

      const { welcomes } = await bob.api<{ welcomes: WelcomeItem[] }>('GET', '/welcomes')
      expect(welcomes).toEqual([
        expect.objectContaining({
          seq: committed.seq,
          data: opaque('welcome-1'),
          handover: opaque('handover-1'),
        }),
      ])
      await bob.api('DELETE', `/welcomes/${welcomes[0]!.id}`)
      expect((await bob.api<{ welcomes: unknown[] }>('GET', '/welcomes')).welcomes).toEqual([])

      const log = await alice.api<{ items: HandshakeItem[] }>('GET', '/handshake?after=0')
      expect(log.items).toEqual([
        expect.objectContaining({ kind: 'commit', epoch: 0, handover: opaque('handover-1') }),
      ])
      expect((await bob.snapshot()).mls).toMatchObject({ inGroup: true, epoch: 1 })

      // A reset starts a new generation that one device then initialises.
      await expectFailure(
        bob.api('POST', '/reset', { ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519' }),
        'forbidden',
      )
      const reset = await alice.api<MlsStatus>('POST', '/reset', {
        ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
      })
      expect(reset).toMatchObject({ generation: 1, initialized: false, inGroup: false })
      const init = { generation: 1, ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519' }
      await bob.api('POST', '/init', init)
      await expectFailure(alice.api('POST', '/init', init), 'conflict')
    })

    it('removes and re-adds a device that lost its group state, with fresh key packages', async () => {
      const h = await setup()
      const { members } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      await commitPending(alice)
      await bob.api('POST', '/rejoin')
      let sync = await alice.api<SyncResponse>('POST', '/sync')
      expect(sync.removes).toEqual([{ memberId: bob.memberId, mdid: bob.mdid }])
      await commitPending(alice)
      await bob.api('POST', '/key-packages', {
        replace: true,
        keyPackages: [{ ciphersuite: SUITE, data: opaque('fresh'), lastResort: true }],
      })
      sync = await alice.api<SyncResponse>('POST', '/sync')
      expect(sync.adds).toEqual([
        { memberId: bob.memberId, mdid: bob.mdid, keyPackage: opaque('fresh') },
      ])
      expect(sync.keyIndex).toBe(1)
    })

    it('requires a new space key after someone leaves before anyone can send again', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 3)
      const [alice, bob, carol] = members as [Member, Member, Member]
      await commitPending(alice)
      await send(bob, channelId, 0, 'before')

      await alice.api('DELETE', `/members/${carol.memberId}`)
      await expectFailure(send(alice, channelId, 0, 'too early'), 'sync_required')
      const sync = await bob.api<SyncResponse>('POST', '/sync')
      expect(sync.removes).toEqual([{ memberId: carol.memberId, mdid: carol.mdid }])
      expect(sync.rotationNeeded).toBe(true)
      // Removing without a new key is refused.
      await expectFailure(
        bob.api('POST', '/commit', {
          generation: 0,
          epoch: sync.epoch,
          commit: opaque('x'),
          handover: opaque('x'),
          keyIndex: sync.keyIndex,
          added: [],
          removed: [carol.mdid],
        }),
        'bad_request',
      )
      await commitPending(bob)
      expect((await alice.snapshot()).mls).toMatchObject({ keyIndex: 1, rotationNeeded: false })
      await expectFailure(send(alice, channelId, 0, 'old key'), 'stale_epoch')
      await send(alice, channelId, 1, 'after')
      await expectFailure(carol.api('GET', `/c/${channelId}/messages`), 'forbidden')
    })

    it('keeps the history for good, pages through it and lets authors edit', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 3)
      const [alice, bob, carol] = members as [Member, Member, Member]
      await commitPending(alice)
      const sent: StoredMessage[] = []
      for (let i = 0; i < 7; i++) sent.push(await send(i % 2 ? bob : alice, channelId, 0, `m${i}`))
      expect(sent.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7])
      await expectFailure(
        alice.api('POST', `/c/${channelId}/messages`, {
          keyIndex: 0,
          msgId: sent[0]!.msgId,
          data: opaque('dupe'),
        }),
        'conflict',
      )

      // A member who joins later reads everything from the start.
      const dave = await joinSpace(
        await new Client(h).register(),
        alice.spaceId,
        await createInvite(alice),
      )
      const latest = await dave.api<MessagesPage>('GET', `/c/${channelId}/messages?limit=3`)
      expect(latest.messages.map((m) => m.seq)).toEqual([5, 6, 7])
      expect(latest.more).toBe(true)
      const older = await dave.api<MessagesPage>(
        'GET',
        `/c/${channelId}/messages?before=5&limit=10`,
      )
      expect(older.messages.map((m) => m.data)).toEqual(['m0', 'm1', 'm2', 'm3'].map(opaque))
      expect(older.more).toBe(false)
      const newer = await dave.api<MessagesPage>('GET', `/c/${channelId}/messages?after=6`)
      expect(newer.messages.map((m) => m.seq)).toEqual([7])
      expect(newer.messages[0]).toMatchObject({ memberId: alice.memberId, mdid: alice.mdid })

      await expectFailure(
        bob.api('PUT', `/c/${channelId}/messages/1`, { keyIndex: 0, data: opaque('hijack') }),
        'forbidden',
      )
      await alice.api('PUT', `/c/${channelId}/messages/1`, { keyIndex: 0, data: opaque('m0 v2') })
      const edited = await bob.api<MessagesPage>('GET', `/c/${channelId}/messages?before=2`)
      expect(edited.messages[0]).toMatchObject({ data: opaque('m0 v2') })
      expect(edited.messages[0]!.editedTs).not.toBeNull()

      await expectFailure(carol.api('DELETE', `/c/${channelId}/messages/2`), 'forbidden')
      await bob.api('DELETE', `/c/${channelId}/messages/2`)
      await alice.api('DELETE', `/c/${channelId}/messages/4`)
      const rest = await carol.api<MessagesPage>('GET', `/c/${channelId}/messages?after=0`)
      expect(rest.messages.map((m) => m.seq)).toEqual([1, 3, 5, 6, 7])
    })

    it('keeps one sealed reaction per member and message and deletes it with the message', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      await commitPending(alice)
      for (let i = 0; i < 3; i++) await send(alice, channelId, 0, `m${i}`)
      const path = (seq: number) => `/c/${channelId}/messages/${seq}/reaction`
      const list = async () =>
        (await alice.api<MessagesPage>('GET', `/c/${channelId}/messages`)).messages
      const socket = await alice.socket()

      await bob.api('PUT', path(2), { keyIndex: 0, data: opaque('one') })
      await alice.api('PUT', path(2), { keyIndex: 0, data: opaque('two') })
      await bob.api('PUT', path(2), { keyIndex: 0, data: opaque('three') })
      const reactions = [
        { memberId: bob.memberId, mdid: bob.mdid, keyIndex: 0, data: opaque('three') },
        { memberId: alice.memberId, mdid: alice.mdid, keyIndex: 0, data: opaque('two') },
      ]
      expect((await list()).map((m) => m.reactions)).toEqual([[], reactions, []])
      await socket.next((e) => e.type === 'reaction' && e.memberId === alice.memberId)
      expect(await socket.next((e) => e.type === 'reaction')).toEqual({
        v: 2,
        type: 'reaction',
        channelId,
        seq: 2,
        memberId: bob.memberId,
        reaction: { ...reactions[0], data: opaque('one') },
      })

      // Everyone can only take back their own.
      await alice.api('DELETE', path(2))
      expect((await list())[1]!.reactions).toEqual([reactions[0]])
      await socket.next((e) => e.type === 'reaction' && e.reaction === null)
      socket.close()
      await alice.api('PUT', `/c/${channelId}/messages/2`, { keyIndex: 0, data: opaque('edited') })
      expect((await list())[1]!.reactions).toEqual([reactions[0]])

      await expectFailure(bob.api('PUT', path(9), { keyIndex: 0, data: opaque('x') }), 'not_found')
      await expectFailure(
        bob.api('PUT', path(1), { keyIndex: 1, data: opaque('x') }),
        'stale_epoch',
      )
      await alice.api('DELETE', `/c/${channelId}/messages/2`)
      expect((await list()).map((m) => m.reactions)).toEqual([[], []])
      await expectFailure(
        bob.api('PUT', path(2), { keyIndex: 0, data: opaque('late') }),
        'not_found',
      )
    })

    it('shares presence and typing only among members who share them', async () => {
      const h = await setup()
      const { members } = await guildWith(h, 3)
      const [alice, bob, carol] = members as [Member, Member, Member]
      const [a, b, c] = [await alice.socket(), await bob.socket(), await carol.socket()]
      type Presence = Extract<ServerEvent, { type: 'presence' }>
      const presence = (members: Presence['members']) => (e: ServerEvent) =>
        e.type === 'presence' && JSON.stringify(e.members) === JSON.stringify(members)
      const sorted = (list: Presence['members']) =>
        [...list].sort((x, y) => (x.memberId < y.memberId ? -1 : 1))

      a.send({ v: 2, type: 'share', online: true, typing: true })
      await a.next(presence([{ memberId: alice.memberId, active: false }]))
      b.send({ v: 2, type: 'active', active: true })
      b.send({ v: 2, type: 'share', online: true, typing: true })
      const both = sorted([
        { memberId: alice.memberId, active: false },
        { memberId: bob.memberId, active: true },
      ])
      await a.next(presence(both))
      await b.next(presence(both))
      a.send({ v: 2, type: 'active', active: true })
      const awake = both.map((m) => ({ ...m, active: true }))
      await b.next(presence(awake))

      // Who does not share sees nothing, and others do not learn that they type.
      c.send({ v: 2, type: 'typing', data: 'c2VhbGVk' })
      a.send({ v: 2, type: 'typing', data: 'c2VhbGVk' })
      expect(await b.next((e) => e.type === 'typing')).toEqual({
        v: 2,
        type: 'typing',
        memberId: alice.memberId,
        data: 'c2VhbGVk',
      })
      a.send({ v: 2, type: 'share', online: true, typing: false })
      a.send({ v: 2, type: 'typing', data: 'YWdhaW4' })
      b.send({ v: 2, type: 'typing', data: 'Ym9i' })

      b.close()
      await a.next(presence([{ memberId: alice.memberId, active: true }]))
      a.send({ v: 2, type: 'share', online: false, typing: false })
      await expect(
        c.next((e) => e.type === 'presence' || e.type === 'typing', 500),
      ).rejects.toThrow('timeout')
      await expect(a.next((e) => e.type === 'typing', 200)).rejects.toThrow('timeout')
      a.close()
      c.close()
    })

    it('lists edits and deletions since a cursor', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      await commitPending(alice)
      const path = (seq: number) => `/c/${channelId}/messages/${seq}`
      const edit = (seq: number, text: string) =>
        alice.api('PUT', path(seq), { keyIndex: 0, data: opaque(text) })
      const changes = (after?: number) =>
        bob.api<ChangesPage>(
          'GET',
          `/c/${channelId}/changes${after === undefined ? '' : `?after=${after}`}`,
        )
      for (let i = 0; i < 4; i++) await send(alice, channelId, 0, `m${i}`)
      await edit(1, 'before')

      const start = await changes()
      expect(start).toMatchObject({ changes: [], lastSeq: 4, more: false })
      expect(await changes(start.cursor)).toEqual(start)

      await edit(3, 'first')
      await alice.api('DELETE', path(2))
      await edit(3, 'second')
      const page = await changes(start.cursor)
      expect(page.changes.map((c) => [c.seq, c.message?.data ?? null])).toEqual([
        [2, null],
        [3, opaque('second')],
      ])
      expect(page.more).toBe(false)
      expect((await changes(page.cursor)).changes).toEqual([])
      expect((await changes(0)).changes.map((c) => c.seq)).toEqual([1, 2, 3])
    })

    it('stores encrypted files in chunks and deletes them with their message', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 3)
      const [alice, bob, carol] = members as [Member, Member, Member]
      await commitPending(alice)
      const path = `/c/${channelId}/files`
      const size = FILE_CHUNK_BYTES + 10
      const chunks = [new Uint8Array(FILE_CHUNK_BYTES).fill(7), new Uint8Array(10).fill(9)]
      const download = async (m: Member, id: string, n: number) =>
        m.client.raw('GET', `/s/${m.spaceId}${path}/${id}/${n}`, undefined, {
          Authorization: `Bearer ${m.token}`,
        })
      const attach = (m: Member, files: string[]) =>
        m.api<StoredMessage>('POST', `/c/${channelId}/messages`, {
          keyIndex: 0,
          msgId: randomId(),
          data: opaque('with files'),
          files,
        })

      const file = randomId()
      await alice.api('POST', path, { id: file, size })
      await expectFailure(bob.api('POST', path, { id: file, size }), 'conflict')
      await expectFailure(bob.api('PUT', `${path}/${file}/0`, chunks[0]), 'not_found')
      await expectFailure(alice.api('PUT', `${path}/${file}/0`, chunks[1]), 'bad_request')
      await expectFailure(alice.api('PUT', `${path}/${file}/2`, chunks[1]), 'bad_request')
      await alice.api('PUT', `${path}/${file}/0`, chunks[0])
      await expectFailure(attach(alice, [file]), 'bad_request')
      await alice.api('PUT', `${path}/${file}/1`, chunks[1])
      await alice.api('PUT', `${path}/${file}/1`, chunks[1])

      // Until a message refers to the file, only its author can read or use it.
      expect((await download(bob, file, 0)).status).toBe(404)
      await expectFailure(attach(bob, [file]), 'not_found')
      const message = await attach(alice, [file])
      const res = await download(bob, file, 0)
      expect(res.headers.get('Content-Type')).toBe('application/octet-stream')
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
      const first = new Uint8Array(await res.arrayBuffer())
      expect(first.length).toBe(FILE_CHUNK_BYTES)
      expect(first.every((b) => b === 7)).toBe(true)
      expect(new Uint8Array(await (await download(bob, file, 1)).arrayBuffer())).toEqual(chunks[1])
      expect((await download(bob, file, 2)).status).toBe(404)

      // A sent file can no longer change, move to another message or be taken back on its own.
      await expectFailure(alice.api('PUT', `${path}/${file}/1`, chunks[1]), 'not_found')
      await expectFailure(attach(alice, [file]), 'not_found')
      await expectFailure(alice.api('DELETE', `${path}/${file}`), 'not_found')

      // It belongs to its channel only.
      const other = randomId()
      await alice.api('POST', '/channels', { id: other, kind: 'text', name: opaque('other') })
      await expectFailure(bob.api('GET', `/c/${other}/files/${file}/0`), 'not_found')

      await alice.api('DELETE', `/c/${channelId}/messages/${message.seq}`)
      expect((await download(bob, file, 0)).status).toBe(404)
      expect((await download(alice, file, 0)).status).toBe(404)

      // One member cannot take all the room, and the server stops before it is full.
      const large = LIMITS.sealedFileBytes
      const reserved: string[] = []
      for (let i = 0; i < 18; i++) {
        const id = randomId()
        await alice.api('POST', path, { id, size: large })
        reserved.push(id)
      }
      await expectFailure(alice.api('POST', path, { id: randomId(), size: large }), 'limit_reached')
      for (let i = 0; i < 4; i++) await carol.api('POST', path, { id: randomId(), size: large })
      await expectFailure(carol.api('POST', path, { id: randomId(), size: large }), 'storage_full')
      await alice.api('DELETE', `${path}/${reserved[0]}`)
      await expect
        .poll(() =>
          carol.api('POST', path, { id: randomId(), size: large }).then(
            () => 'ok',
            (err: ApiFailure) => err.code,
          ),
        )
        .toBe('ok')

      // Deleting the channel deletes its files and frees their room.
      await alice.api('DELETE', `/channels/${channelId}`)
      await expectFailure(carol.api('POST', path, { id: randomId(), size: large }), 'not_found')
      await expect
        .poll(async () => {
          for (let i = 0; i < 18; i++) {
            const id = randomId()
            try {
              await bob.api('POST', `/c/${other}/files`, { id, size: large })
            } catch (err) {
              return (err as ApiFailure).code
            }
          }
          return 'ok'
        })
        .toBe('ok')
      await alice.api('DELETE', '')
    })

    it('lets another device of a member join with the member secret and send right away', async () => {
      const h = await setup()
      const { members, channelId, spaceId } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      await commitPending(alice)
      const laptop = deviceRegistration()
      await expectFailure(
        bob.client.api('POST', `/s/${spaceId}/devices`, {
          memberId: bob.memberId,
          secret: secret(),
          device: laptop,
        }),
        'unauthorized',
      )
      // With the right secret, an unregistered device learns that only the device is missing.
      await expectFailure(
        new Member(bob.client, spaceId, bob.memberId, laptop.mdid, bob.memberSecret).auth(),
        'forbidden',
      )
      await bob.client.api('POST', `/s/${spaceId}/devices`, {
        memberId: bob.memberId,
        secret: bob.memberSecret,
        device: laptop,
      })
      const bob2 = await new Member(
        bob.client,
        spaceId,
        bob.memberId,
        laptop.mdid,
        bob.memberSecret,
      ).auth()
      await send(bob2, channelId, 0, 'from the laptop')
      expect((await bob2.snapshot()).mls).toMatchObject({ inGroup: false, pendingAdds: 1 })
      const sync = await alice.api<SyncResponse>('POST', '/sync')
      expect(sync.adds.map((a) => a.mdid)).toEqual([laptop.mdid])

      // A member removes their own lost device; that requires a new space key as well.
      await expectFailure(alice.api('DELETE', `/devices/${laptop.mdid}`), 'forbidden')
      await bob.api('DELETE', `/devices/${laptop.mdid}`)
      await expectFailure(bob2.snapshot(), 'forbidden')
      await expectFailure(bob2.auth(), 'forbidden')
      await expectFailure(
        bob.client.api('POST', `/s/${spaceId}/devices`, {
          memberId: bob.memberId,
          secret: bob.memberSecret,
          device: laptop,
        }),
        'conflict',
      )
      expect((await alice.snapshot()).mls.rotationNeeded).toBe(true)
      const rotate = async (from: string) =>
        bob.api('PUT', '/secret', {
          from: await hashSecret(from),
          secretHash: await hashSecret(secret()),
        })
      await expectFailure(rotate(secret()), 'conflict')
      await rotate(bob.memberSecret)
      await expectFailure(bob.auth(), 'unauthorized')
    })

    it('creates direct messages with a one-time secret and delivers mailbox items privately', async () => {
      const h = await setup()
      const { members } = await guildWith(h, 3)
      const [alice, bob, carol] = members as [Member, Member, Member]
      const joinSecret = secret()
      const { owner: aliceDm, spaceId: dmId } = await createSpace(alice.client, 'dm', {
        joinSecretHash: await hashSecret(joinSecret),
      })
      await expectFailure(aliceDm.api('POST', '/invites', {}), 'bad_request')

      await alice.api('POST', '/mailbox', { to: bob.memberId, data: opaque('sealed dm invite') })
      await expectFailure(
        alice.api('POST', '/mailbox', { to: randomId(), data: opaque('x') }),
        'not_found',
      )
      expect((await carol.api<{ items: MailboxItem[] }>('GET', '/mailbox')).items).toEqual([])
      const inbox = await bob.api<{ items: MailboxItem[] }>('GET', '/mailbox')
      expect(inbox.items.map((i) => i.data)).toEqual([opaque('sealed dm invite')])
      await bob.api('DELETE', `/mailbox/${inbox.items[0]!.id}`)
      expect((await bob.api<{ items: MailboxItem[] }>('GET', '/mailbox')).items).toEqual([])

      const join = async (client: Client, s: string) => {
        const memberSecret = secret()
        const member = await memberRegistration(memberSecret)
        const device = deviceRegistration()
        await client.api('POST', `/s/${dmId}/join`, {
          ...(await client.ticket(dmId)),
          joinSecret: s,
          member,
          device,
          proof: secret(),
        })
        return new Member(client, dmId, member.memberId, device.mdid, memberSecret).auth()
      }
      await expectFailure(join(carol.client, secret()), 'not_found')
      const bobDm = await join(bob.client, joinSecret)
      await expectFailure(join(carol.client, joinSecret), 'not_found')
      const snap = await bobDm.snapshot()
      expect(snap.kind).toBe('dm')
      expect(snap.members.map((m) => m.memberId)).toEqual([aliceDm.memberId, bobDm.memberId])
      // Pseudonyms differ between the guild and the direct message.
      expect(bobDm.memberId).not.toBe(bob.memberId)
    })

    it('links a second device with a one-time link and passes the sealed account key', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      const proof = secret()
      const { linkId } = await alice.api<{ linkId: string }>('POST', '/account/links', {
        epoch: 0,
        proofHash: await hashSecret(proof),
        transfer: opaque('sealed account key'),
      })

      const phone = new Client(h)
      const linkBody = { accountId: alice.accountId, linkId }
      await expectFailure(
        phone.api('POST', '/account/link/options', { ...linkBody, proof: secret() }),
        'not_found',
      )
      const { token, options } = await phone.api<{ token: string; options: { challenge: string } }>(
        'POST',
        '/account/link/options',
        { ...linkBody, proof },
      )
      const linked = await phone.api<{ deviceId: string; transfer: string }>(
        'POST',
        '/account/link/verify',
        { ...linkBody, proof, token, response: fakeRegistrationResponse(options.challenge) },
      )
      expect(linked.transfer).toBe(opaque('sealed account key'))
      const account = await phone.api<AccountResponse>('GET', '/account')
      expect(account.devices).toHaveLength(2)
      await expectFailure(
        new Client(h).api('POST', '/account/link/options', { ...linkBody, proof }),
        'not_found',
      )

      // A signed-in device without the key claims it through a fresh link.
      const proof2 = secret()
      const link2 = await alice.api<{ linkId: string }>('POST', '/account/links', {
        epoch: 0,
        proofHash: await hashSecret(proof2),
        transfer: opaque('again'),
      })
      await expectFailure(
        phone.api('POST', `/account/links/${link2.linkId}/claim`, { proof: secret() }),
        'not_found',
      )
      const claimed = await phone.api<{ transfer: string }>(
        'POST',
        `/account/links/${link2.linkId}/claim`,
        { proof: proof2 },
      )
      expect(claimed.transfer).toBe(opaque('again'))

      await alice.api('DELETE', `/account/devices/${linked.deviceId}`)
      await expectFailure(phone.api('GET', '/account'), 'unauthorized')
    })

    it('deletes an account and its sessions', async () => {
      const h = await setup()
      const alice = await new Client(h).register()
      await alice.api('DELETE', '/account')
      await expectFailure(alice.api('GET', '/account'), 'unauthorized')
      await expectFailure(alice.login(true), 'unauthorized')
    })

    it('pushes space events to connected members and account events to devices', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      await commitPending(alice)
      const socket = await bob.socket()
      const accountSocket = await bob.client.socket('/account/ws')
      await send(alice, channelId, 0, 'live')
      const event = (await socket.next((e) => e.type === 'message')) as Extract<
        SpaceEvent,
        { type: 'message' }
      >
      expect(event).toMatchObject({ channelId, message: { data: opaque('live') } })

      await alice.api('PATCH', '', { name: opaque('neu') })
      await socket.next((e) => e.type === 'space_changed')
      await bob.client.api('PUT', `/account/keyring/${randomId()}`, {
        epoch: 0,
        version: 0,
        data: opaque('x'),
      })
      await accountSocket.next((e) => e.type === 'keyring_changed')

      await alice.api('POST', '/mailbox', { to: bob.memberId, data: opaque('for bob') })
      await socket.next((e) => e.type === 'mailbox')

      await alice.api('DELETE', `/members/${bob.memberId}`)
      await socket.next((e) => e.type === 'space_removed')
      socket.close()
      accountSocket.close()

      const stranger = await new Client(h).register()
      await expect(stranger.socket(`/s/${alice.spaceId}/ws?token=${bob.token}`)).rejects.toThrow()
      await expect(stranger.socket(`/s/${alice.spaceId}/ws`)).rejects.toThrow()
    })

    it('pushes to devices whose app is closed, without content or author', async () => {
      const h = await setup()
      const { members, channelId, spaceId } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      await commitPending(alice)
      const subscription = (name = randomId()) => ({
        endpoint: `https://updates.push.services.mozilla.com/${name}`,
        p256dh: toBase64Url(new Uint8Array(65).fill(4)),
        auth: toBase64Url(new Uint8Array(16)),
      })
      const settled = () => new Promise((r) => setTimeout(r, 100))

      const account = await bob.client.api<AccountResponse>('GET', '/account')
      expect(fromBase64Url(account.pushKey)).toHaveLength(65)
      for (const endpoint of [
        'https://example.org/push',
        'http://fcm.googleapis.com/x',
        'https://fcm.googleapis.com:8443/x',
        'https://fcm.googleapis.com.example.org/x',
        'https://127.0.0.1/x',
      ]) {
        await expectFailure(bob.api('PUT', '/push', { ...subscription(), endpoint }), 'bad_request')
      }

      const toBob = subscription()
      const toAlice = subscription()
      expect((await bob.snapshot()).push).toBe(false)
      await bob.api('PUT', '/push', toBob)
      await alice.api('PUT', '/push', toAlice)
      expect((await bob.snapshot()).push).toBe(true)

      await send(alice, channelId, 0, 'one')
      await expect.poll(() => pushesTo(toBob.endpoint).length).toBe(1)
      expect(pushesTo(toBob.endpoint)[0]).toEqual({
        address: { ...toBob, origin: h.origin },
        payload: { v: 2, type: 'message', kind: 'guild', spaceId, channelId },
      })
      // A burst of messages is one push, and authors hear nothing of their own messages.
      await send(alice, channelId, 0, 'two')
      await settled()
      expect(pushesTo(toBob.endpoint)).toHaveLength(1)
      expect(pushesTo(toAlice.endpoint)).toHaveLength(0)

      // No push while Bob uses the app; once he leaves it, the next message counts again.
      const socket = await bob.socket()
      socket.send({ v: 2, type: 'active', active: true })
      await settled()
      await send(alice, channelId, 0, 'three')
      await socket.next((e) => e.type === 'message')
      await settled()
      expect(pushesTo(toBob.endpoint)).toHaveLength(1)
      socket.send({ v: 2, type: 'active', active: false })
      await settled()
      await send(alice, channelId, 0, 'four')
      await expect.poll(() => pushesTo(toBob.endpoint).length).toBe(2)

      // A muted channel and a muted server stay silent on every device of the member.
      for (const muted of [channelId, '']) {
        await bob.api('PUT', '/mute', { channelId: muted, muted: true })
        expect((await bob.snapshot()).muted).toEqual([muted])
        expect((await alice.snapshot()).muted).toEqual([])
        socket.send({ v: 2, type: 'active', active: true })
        socket.send({ v: 2, type: 'active', active: false })
        await settled()
        await send(alice, channelId, 0, 'muted')
        await settled()
        expect(pushesTo(toBob.endpoint)).toHaveLength(2)
        await bob.api('PUT', '/mute', { channelId: muted, muted: false })
      }
      await expectFailure(
        bob.api('PUT', '/mute', { channelId: randomId(), muted: true }),
        'not_found',
      )

      // Someone wants to start a direct message.
      await alice.api('POST', '/mailbox', { to: bob.memberId, data: opaque('for bob') })
      await expect.poll(() => pushesTo(toBob.endpoint).length).toBe(3)
      expect(pushesTo(toBob.endpoint)[2]!.payload).toEqual({ v: 2, type: 'request' })
      socket.close()

      // Push services may reject a new address for a few seconds. The push still arrives, once.
      const fresh = subscription(`fresh-${randomId()}`)
      await alice.api('PUT', '/push', fresh)
      await send(bob, channelId, 0, 'early')
      await expect.poll(() => pushesTo(fresh.endpoint).length, { timeout: 5000 }).toBe(3)
      await new Promise((r) => setTimeout(r, 700))
      expect(pushesTo(fresh.endpoint)).toHaveLength(3)
      expect((await alice.snapshot()).push).toBe(true)

      // An address that keeps failing is forgotten.
      const gone = subscription(`gone-${randomId()}`)
      await alice.api('PUT', '/push', gone)
      const inbox = await alice.socket()
      inbox.send({ v: 2, type: 'active', active: true })
      inbox.send({ v: 2, type: 'active', active: false })
      await settled()
      await send(bob, channelId, 0, 'hello')
      await expect
        .poll(async () => (await alice.snapshot()).push, { timeout: 8000, interval: 200 })
        .toBe(false)
      expect(pushesTo(gone.endpoint).length).toBeGreaterThan(1)
      inbox.close()
      await bob.api('DELETE', '/push')
      expect((await bob.snapshot()).push).toBe(false)
    }, 20_000)

    it('reaches every device of a large server in batches', async () => {
      const h = await setup()
      const { members, channelId } = await guildWith(h, 43)
      const endpoints = await Promise.all(
        members.slice(1).map(async (m) => {
          const endpoint = `https://updates.push.services.mozilla.com/${randomId()}`
          await m.api('PUT', '/push', {
            endpoint,
            p256dh: toBase64Url(new Uint8Array(65).fill(4)),
            auth: toBase64Url(new Uint8Array(16)),
          })
          return endpoint
        }),
      )
      await send(members[0]!, channelId, 0, 'to everyone')
      await expect
        .poll(() => endpoints.map((e) => pushesTo(e).length), { timeout: 5000 })
        .toEqual(endpoints.map(() => 1))
    })

    it('runs calls through the media interface and counts usage', async () => {
      const h = await setup()
      const { members } = await guildWith(h, 2)
      const [alice, bob] = members as [Member, Member]
      const voice = randomId()
      await alice.api('POST', '/channels', { id: voice, kind: 'voice', name: opaque('Lesesaal') })
      const stranger = await createSpace(await new Client(h).register())
      const res = await stranger.owner.client.raw(
        'POST',
        `/s/${alice.spaceId}/c/${voice}/call/join`,
        undefined,
        {
          Authorization: `Bearer ${stranger.owner.token}`,
        },
      )
      expect(res.status).toBe(401)

      const aj = await alice.api<{ participants: unknown[] }>('POST', `/c/${voice}/call/join`)
      expect(aj.participants).toHaveLength(1)
      await alice.api('POST', `/c/${voice}/call/push`, {
        sdp: 'v=0 offer',
        tracks: [{ mid: '0', kind: 'audio' }],
      })
      await bob.api('POST', `/c/${voice}/call/join`)
      await expectFailure(
        bob.api('POST', `/c/${voice}/call/pull`, { tracks: [{ mdid: alice.mdid, kind: 'video' }] }),
        'not_found',
      )
      const pulled = await bob.api<{ tracks: { mdid: string; kind: string }[] }>(
        'POST',
        `/c/${voice}/call/pull`,
        { tracks: [{ mdid: alice.mdid, kind: 'audio' }] },
      )
      expect(pulled.tracks).toEqual([expect.objectContaining({ mdid: alice.mdid, kind: 'audio' })])
      await bob.api('POST', `/c/${voice}/call/state`, { muted: true, camera: false, screen: false })
      const hb = await bob.api<{ budgetExceeded: boolean }>('POST', `/c/${voice}/call/heartbeat`)
      expect(hb.budgetExceeded).toBe(false)
      const snap = await alice.snapshot()
      expect(snap.calls[voice]).toEqual([
        expect.objectContaining({ memberId: alice.memberId, tracks: ['audio'] }),
        expect.objectContaining({ memberId: bob.memberId, muted: true }),
      ])
      await bob.api('POST', `/c/${voice}/call/leave`)
      await alice.api('POST', `/c/${voice}/call/leave`)
      expect((await alice.snapshot()).calls[voice]).toBeUndefined()
    })

    it('rate limits sign-up attempts per network', async () => {
      const h = await setup()
      const ip = `192.168.${Math.floor(Math.random() * 250)}.7`
      let limited = false
      for (let i = 0; i < 30 && !limited; i++) {
        const res = await h.fetch('/api/v2/account/login/options', { method: 'POST', body: {}, ip })
        limited = res.status === 429
      }
      expect(limited).toBe(true)
    })

    it('lets members sign in to many spaces from one network, but limits wrong secrets', async () => {
      const h = await setup()
      const { members, spaceId } = await guildWith(h, 1)
      const [owner] = members as [Member]
      const ip = `192.168.${Math.floor(Math.random() * 250)}.9`
      const attempt = (secret: string) =>
        h.fetch(`/api/v2/s/${spaceId}/auth`, {
          method: 'POST',
          body: { memberId: owner.memberId, secret, mdid: owner.mdid },
          ip,
        })
      for (let i = 0; i < 40; i++) expect((await attempt(owner.memberSecret)).status).toBe(200)
      let limited = false
      for (let i = 0; i < 30 && !limited; i++) limited = (await attempt(secret())).status === 429
      expect(limited).toBe(true)
      expect((await attempt(owner.memberSecret)).status).toBe(429)
    })
  })
}
