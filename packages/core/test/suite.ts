import { describe, expect, it } from 'vitest'
import {
  type ChannelState,
  type GuildSnapshot,
  type MeResponse,
  type MessagesPage,
  type ServerEvent,
  type SyncResponse,
  fromBase64Url,
  randomId,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import { fakeAuthenticationResponse, fakeRegistrationResponse } from './fakes.ts'

export { createFakeMedia, createFakeVerifier } from './fakes.ts'

export interface TestSocket {
  next(predicate: (e: ServerEvent) => boolean, timeoutMs?: number): Promise<ServerEvent>
  close(): void
}

/** What a core test needs from an adapter: HTTP and WebSockets against a fresh server. */
export interface Harness {
  origin: string
  fetch(
    path: string,
    init: { method?: string; body?: unknown; cookie?: string; ip: string; origin?: string },
  ): Promise<Response>
  socket(path: string, cookie: string, ip: string): Promise<TestSocket>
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

let ipCounter = 1

class Client {
  cookie = ''
  userId = ''
  deviceId = ''
  credentialId = ''
  readonly ip = `10.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}.1`

  private readonly h: Harness

  constructor(h: Harness) {
    this.h = h
  }

  async raw(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await this.h.fetch(`/api/v1${path}`, {
      method,
      body,
      cookie: this.cookie,
      ip: this.ip,
    })
    const setCookie = res.headers.get('Set-Cookie')
    if (setCookie) {
      const value = /__Host-exedra_session=([^;]*)/.exec(setCookie)?.[1] ?? ''
      this.cookie = value ? `__Host-exedra_session=${value}` : ''
    }
    return res
  }

  async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body)
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : undefined
    if (!res.ok)
      throw new ApiFailure(res.status, (data as { error?: string } | undefined)?.error ?? '')
    return data as T
  }

  async register(name: string): Promise<this> {
    const { token, options } = await this.api<{ token: string; options: { challenge: string } }>(
      'POST',
      '/auth/register/options',
      { displayName: name },
    )
    this.credentialId = randomId()
    const res = await this.api<{ userId: string; deviceId: string }>(
      'POST',
      '/auth/register/verify',
      {
        token,
        response: fakeRegistrationResponse(options.challenge, this.credentialId),
        deviceLabel: 'Test browser',
      },
    )
    this.userId = res.userId
    this.deviceId = res.deviceId
    return this
  }

  async login(keepDevice: boolean): Promise<{ newDevice: boolean }> {
    const { token, options } = await this.api<{ token: string; options: { challenge: string } }>(
      'POST',
      '/auth/login/options',
      {},
    )
    const res = await this.api<{ deviceId: string; newDevice: boolean }>(
      'POST',
      '/auth/login/verify',
      {
        token,
        response: fakeAuthenticationResponse(options.challenge, this.credentialId, this.userId),
        deviceLabel: 'Test browser',
        ...(keepDevice ? { deviceId: this.deviceId } : {}),
      },
    )
    this.deviceId = res.deviceId
    return { newDevice: res.newDevice }
  }

  async uploadKeyPackages(n = 3): Promise<void> {
    const keyPackages = Array.from({ length: n }, (_, i) => ({
      ciphersuite: 'MLS_256_XWING_AES256GCM_SHA512_Ed25519',
      data: toBase64Url(new TextEncoder().encode(`kp-${this.deviceId}-${i}`)),
      lastResort: i === n - 1,
    }))
    await this.api('POST', '/me/key-packages', { keyPackages })
  }

  socket(path: string): Promise<TestSocket> {
    return this.h.socket(`/api/v1${path}`, this.cookie, this.ip)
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

const opaque = (text: string) => toBase64Url(new TextEncoder().encode(text))

async function guildWithMembers(h: Harness, names: string[]) {
  const clients = await Promise.all(names.map((n) => new Client(h).register(n)))
  const [owner, ...others] = clients
  const { guildId } = await owner!.api<{ guildId: string }>('POST', '/guilds', {
    name: 'Seminar',
    firstChannelName: 'allgemeines',
  })
  if (others.length > 0) {
    const invite = await owner!.api<{ code: string }>('POST', `/guilds/${guildId}/invites`, {
      ttlSeconds: 3600,
    })
    for (const c of others) await c.api('POST', `/invites/${guildId}/${invite.code}`)
  }
  const snap = await owner!.api<GuildSnapshot>('GET', `/guilds/${guildId}`)
  return { clients, guildId, channelId: snap.channels[0]!.id }
}

/** Sets up an initialized group with all members added, using opaque stand-in ciphertexts. */
async function groupWithAll(h: Harness, names: string[]) {
  const g = await guildWithMembers(h, names)
  const [owner, ...others] = g.clients
  for (const c of others) await c.uploadKeyPackages()
  const state = await owner!.api<ChannelState>('GET', `/channels/${g.channelId}`)
  await owner!.api('POST', `/channels/${g.channelId}/init`, {
    generation: state.generation,
    ciphersuite: state.ciphersuite,
  })
  const sync = await owner!.api<SyncResponse>('POST', `/channels/${g.channelId}/sync`)
  await owner!.api('POST', `/channels/${g.channelId}/commit`, {
    generation: sync.generation,
    epoch: sync.epoch,
    commit: opaque('commit-add'),
    welcome: opaque('welcome'),
    added: sync.adds.map((a) => a.deviceId),
    removed: [],
  })
  return g
}

export function defineCoreSuite(name: string, setup: () => Promise<Harness>): void {
  describe(`core against ${name}`, () => {
    it('registers with a passkey, signs in again and rejects anonymous access', async () => {
      const h = await setup()
      const alice = await new Client(h).register('Alice')
      const me = await alice.api<MeResponse>('GET', '/me')
      expect(me.displayName).toBe('Alice')
      expect(me.devices).toHaveLength(1)

      const anonymous = new Client(h)
      await expectFailure(anonymous.api('GET', '/me'), 'unauthorized')

      await alice.api('POST', '/auth/logout')
      await expectFailure(alice.api('GET', '/me'), 'unauthorized')
      const firstDevice = alice.deviceId
      expect(await alice.login(true)).toEqual({ newDevice: false })
      expect(alice.deviceId).toBe(firstDevice)
      expect((await alice.api<MeResponse>('GET', '/me')).userId).toBe(alice.userId)

      // A synced passkey used in a fresh browser becomes a device of its own.
      const fresh = await alice.login(false)
      expect(fresh.newDevice).toBe(true)
      expect(alice.deviceId).not.toBe(firstDevice)
      expect((await alice.api<MeResponse>('GET', '/me')).devices).toHaveLength(2)
    })

    it('rejects cross-site requests and invalid input', async () => {
      const h = await setup()
      const alice = await new Client(h).register('Alice')
      const res = await h.fetch('/api/v1/guilds', {
        method: 'POST',
        body: { name: 'x', firstChannelName: 'y' },
        cookie: alice.cookie,
        ip: alice.ip,
      })
      expect(res.status).toBe(200)
      const foreign = await h.fetch('/api/v1/guilds', {
        method: 'POST',
        body: { name: 'x', firstChannelName: 'y' },
        cookie: alice.cookie,
        ip: alice.ip,
        origin: 'https://evil.example',
      })
      expect(foreign.status).toBe(403)
      await expectFailure(
        alice.api('POST', '/guilds', { name: '', firstChannelName: 'y' }),
        'bad_request',
      )
      await expectFailure(
        alice.api('POST', '/guilds', { name: 'a\u0000b', firstChannelName: 'y' }),
        'bad_request',
      )
    })

    it('enforces roles for channels, invites and removal', async () => {
      const h = await setup()
      const { clients, guildId } = await guildWithMembers(h, ['Owner', 'Bea', 'Carl'])
      const [owner, bea, carl] = clients as [Client, Client, Client]

      await expectFailure(
        bea.api('POST', `/guilds/${guildId}/channels`, { name: 'neu', kind: 'text' }),
        'forbidden',
      )
      await expectFailure(
        bea.api('POST', `/guilds/${guildId}/invites`, { ttlSeconds: 3600 }),
        'forbidden',
      )
      await owner.api('PATCH', `/guilds/${guildId}/members/${bea.userId}`, { role: 'admin' })
      const { channelId } = await bea.api<{ channelId: string }>(
        'POST',
        `/guilds/${guildId}/channels`,
        {
          name: 'lesesaal',
          kind: 'voice',
        },
      )
      await bea.api('PATCH', `/guilds/${guildId}/channels/${channelId}`, { name: 'lesesaal-süd' })
      let snap = await carl.api<GuildSnapshot>('GET', `/guilds/${guildId}`)
      expect(snap.channels.map((c) => c.name)).toContain('lesesaal-süd')
      expect(snap.members.find((m) => m.userId === bea.userId)?.role).toBe('admin')

      await expectFailure(
        bea.api('DELETE', `/guilds/${guildId}/members/${owner.userId}`),
        'forbidden',
      )
      await expectFailure(
        carl.api('DELETE', `/guilds/${guildId}/members/${bea.userId}`),
        'forbidden',
      )
      await bea.api('DELETE', `/guilds/${guildId}/members/${carl.userId}`)
      await expectFailure(carl.api('GET', `/guilds/${guildId}`), 'not_found')
      expect((await carl.api<MeResponse>('GET', '/me')).guilds).toHaveLength(0)

      await bea.api('DELETE', `/guilds/${guildId}/channels/${channelId}`)
      snap = await owner.api<GuildSnapshot>('GET', `/guilds/${guildId}`)
      expect(snap.channels).toHaveLength(1)
    })

    it('rejects unknown invites and lets members leave again', async () => {
      const h = await setup()
      const { clients, guildId } = await guildWithMembers(h, ['Owner', 'Bea'])
      const [owner, bea] = clients as [Client, Client]
      const stranger = await new Client(h).register('Stranger')
      await expectFailure(stranger.api('POST', `/invites/${guildId}/${randomId(16)}`), 'not_found')
      const invite = await owner.api<{ code: string; expiresAt: number }>(
        'POST',
        `/guilds/${guildId}/invites`,
        {
          ttlSeconds: 86400,
        },
      )
      const preview = await stranger.api<{ guildName: string; memberCount: number }>(
        'GET',
        `/invites/${guildId}/${invite.code}`,
      )
      expect(preview).toMatchObject({ guildName: 'Seminar', memberCount: 2 })
      await bea.api('POST', `/guilds/${guildId}/leave`)
      expect((await owner.api<GuildSnapshot>('GET', `/guilds/${guildId}`)).members).toHaveLength(1)
    })

    it('orders MLS handshakes by epoch and routes welcome messages', async () => {
      const h = await setup()
      const { clients, channelId } = await guildWithMembers(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]

      let state = await alice.api<ChannelState>('GET', `/channels/${channelId}`)
      expect(state.initialized).toBe(false)
      await alice.api('POST', `/channels/${channelId}/init`, {
        generation: state.generation,
        ciphersuite: state.ciphersuite,
      })
      await expectFailure(
        bob.api('POST', `/channels/${channelId}/init`, {
          generation: state.generation,
          ciphersuite: state.ciphersuite,
        }),
        'conflict',
      )

      let sync = await alice.api<SyncResponse>('POST', `/channels/${channelId}/sync`)
      expect(sync.adds).toHaveLength(0)
      expect(sync.missingKeyPackages).toEqual([bob.deviceId])
      await bob.uploadKeyPackages(2)
      sync = await alice.api<SyncResponse>('POST', `/channels/${channelId}/sync`)
      expect(sync.adds).toEqual([
        expect.objectContaining({
          userId: bob.userId,
          deviceId: bob.deviceId,
          keyPackage: opaque(`kp-${bob.deviceId}-0`),
        }),
      ])

      await expectFailure(
        alice.api('POST', `/channels/${channelId}/commit`, {
          generation: sync.generation,
          epoch: sync.epoch + 1,
          commit: opaque('c'),
          welcome: opaque('w'),
          added: [bob.deviceId],
          removed: [],
        }),
        'stale_epoch',
      )
      await expectFailure(
        alice.api('POST', `/channels/${channelId}/commit`, {
          generation: sync.generation,
          epoch: sync.epoch,
          commit: opaque('c'),
          welcome: opaque('w'),
          added: [randomId()],
          removed: [],
        }),
        'bad_request',
      )
      const committed = await alice.api<{ seq: number; epoch: number }>(
        'POST',
        `/channels/${channelId}/commit`,
        {
          generation: sync.generation,
          epoch: sync.epoch,
          commit: opaque('commit-1'),
          welcome: opaque('welcome-1'),
          added: [bob.deviceId],
          removed: [],
        },
      )
      expect(committed.epoch).toBe(1)

      const welcomes = await bob.api<{
        welcomes: { id: number; channelId: string; data: string }[]
      }>('GET', '/me/welcomes')
      expect(welcomes.welcomes).toEqual([
        expect.objectContaining({ channelId, data: opaque('welcome-1') }),
      ])
      await bob.api('DELETE', `/me/welcomes/${welcomes.welcomes[0]!.id}`)
      expect((await bob.api<{ welcomes: unknown[] }>('GET', '/me/welcomes')).welcomes).toHaveLength(
        0,
      )

      state = await bob.api<ChannelState>('GET', `/channels/${channelId}`)
      expect(state).toMatchObject({ inGroup: true, epoch: 1, joinedSeq: committed.seq })

      await expectFailure(
        bob.api('POST', `/channels/${channelId}/messages`, {
          generation: 0,
          epoch: 0,
          data: opaque('old'),
        }),
        'stale_epoch',
      )
      const m1 = await bob.api<{ seq: number }>('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 1,
        data: opaque('ciphertext-from-bob'),
      })
      const m2 = await alice.api<{ seq: number }>('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 1,
        data: opaque('ciphertext-from-alice'),
      })
      expect(m2.seq).toBe(m1.seq + 1)

      const page = await bob.api<MessagesPage>('GET', `/channels/${channelId}/messages?after=0`)
      expect(page.messages.map((m) => m.data)).toEqual([
        opaque('ciphertext-from-bob'),
        opaque('ciphertext-from-alice'),
      ])
      expect(page.messages[0]).toMatchObject({ senderUserId: bob.userId, kind: 'app' })
      const alicePage = await alice.api<MessagesPage>(
        'GET',
        `/channels/${channelId}/messages?after=0`,
      )
      expect(alicePage.messages[0]).toMatchObject({ kind: 'commit', data: opaque('commit-1') })
    })

    it('blocks new messages until a removed member is removed from the group', async () => {
      const h = await setup()
      const { clients, guildId, channelId } = await groupWithAll(h, ['Alice', 'Bob', 'Carol'])
      const [alice, bob, carol] = clients as [Client, Client, Client]
      await alice.api('DELETE', `/guilds/${guildId}/members/${carol.userId}`)

      await expectFailure(
        alice.api('POST', `/channels/${channelId}/messages`, {
          generation: 0,
          epoch: 1,
          data: opaque('x'),
        }),
        'sync_required',
      )
      const sync = await bob.api<SyncResponse>('POST', `/channels/${channelId}/sync`)
      expect(sync.removes).toEqual([{ userId: carol.userId, deviceId: carol.deviceId }])
      await bob.api('POST', `/channels/${channelId}/commit`, {
        generation: 0,
        epoch: 1,
        commit: opaque('remove-carol'),
        added: [],
        removed: [carol.deviceId],
      })
      await alice.api('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 2,
        data: opaque('after'),
      })
      await expectFailure(carol.api('GET', `/channels/${channelId}/messages?after=0`), 'forbidden')
    })

    it('holds new messages until a newly joined device is in the group', async () => {
      const h = await setup()
      const { clients, guildId, channelId } = await groupWithAll(h, ['Alice', 'Bob'])
      const [alice] = clients as [Client, Client]
      const carol = await new Client(h).register('Carol')
      await carol.uploadKeyPackages()
      const invite = await alice.api<{ code: string }>('POST', `/guilds/${guildId}/invites`, {
        ttlSeconds: 3600,
      })
      await carol.api('POST', `/invites/${guildId}/${invite.code}`)

      await expectFailure(
        alice.api('POST', `/channels/${channelId}/messages`, {
          generation: 0,
          epoch: 1,
          data: opaque('too early'),
        }),
        'sync_required',
      )
      const sync = await alice.api<SyncResponse>('POST', `/channels/${channelId}/sync`)
      expect(sync.adds.map((a) => a.deviceId)).toEqual([carol.deviceId])
      await alice.api('POST', `/channels/${channelId}/commit`, {
        generation: 0,
        epoch: 1,
        commit: opaque('add-carol'),
        welcome: opaque('welcome-carol'),
        added: [carol.deviceId],
        removed: [],
      })
      await alice.api('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 2,
        data: opaque('now everyone can read it'),
      })

      // A device without key packages cannot be added yet and must not block the channel.
      const dave = await new Client(h).register('Dave')
      await dave.api('POST', `/invites/${guildId}/${invite.code}`)
      const syncDave = await alice.api<SyncResponse>('POST', `/channels/${channelId}/sync`)
      expect(syncDave.missingKeyPackages).toEqual([dave.deviceId])
      await alice.api('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 2,
        data: opaque('dave is skipped for now'),
      })
    })

    it('only lets authors delete their messages and prunes fetched ciphertexts', async () => {
      const h = await setup()
      const { clients, channelId } = await groupWithAll(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]
      const { seq } = await alice.api<{ seq: number }>('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 1,
        data: opaque('to-delete'),
      })
      await expectFailure(bob.api('DELETE', `/channels/${channelId}/messages/${seq}`), 'forbidden')
      await alice.api('DELETE', `/channels/${channelId}/messages/${seq}`)
      const page = await bob.api<MessagesPage>('GET', `/channels/${channelId}/messages?after=0`)
      expect(page.messages.find((m) => m.seq === seq)).toBeUndefined()

      const kept = await alice.api<{ seq: number }>('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 1,
        data: opaque('kept'),
      })
      await alice.api('POST', `/channels/${channelId}/ack`, { seq: kept.seq })
      expect(
        (await bob.api<MessagesPage>('GET', `/channels/${channelId}/messages?after=0`)).messages,
      ).toHaveLength(1)
      await bob.api('POST', `/channels/${channelId}/ack`, { seq: kept.seq })
      expect(
        (await bob.api<MessagesPage>('GET', `/channels/${channelId}/messages?after=0`)).messages,
      ).toHaveLength(0)
    })

    it('starts a new group generation for a ciphersuite change', async () => {
      const h = await setup()
      const { clients, channelId } = await groupWithAll(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]
      await expectFailure(
        bob.api('POST', `/channels/${channelId}/reset`, {
          ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
        }),
        'forbidden',
      )
      const state = await alice.api<ChannelState>('POST', `/channels/${channelId}/reset`, {
        ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
      })
      expect(state).toMatchObject({
        generation: 1,
        initialized: false,
        ciphersuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
      })
    })

    it('creates direct messages only between people who share a server', async () => {
      const h = await setup()
      const { clients } = await guildWithMembers(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]
      const stranger = await new Client(h).register('Stranger')
      await expectFailure(alice.api('POST', '/dms', { userId: stranger.userId }), 'forbidden')
      const { channelId } = await alice.api<{ channelId: string }>('POST', '/dms', {
        userId: bob.userId,
      })
      const again = await bob.api<{ channelId: string }>('POST', '/dms', { userId: alice.userId })
      expect(again.channelId).toBe(channelId)
      expect((await bob.api<MeResponse>('GET', '/me')).dms).toEqual([
        { channelId, peerId: alice.userId, peerName: 'Alice' },
      ])
      await expectFailure(stranger.api('GET', `/channels/${channelId}`), 'forbidden')
      const state = await bob.api<ChannelState>('GET', `/channels/${channelId}`)
      expect(state.kind).toBe('dm')
    })

    it('links a second device with a one-time secret and revokes it again', async () => {
      const h = await setup()
      const alice = await new Client(h).register('Alice')
      const secret = randomId(32)
      const secretHash = await linkHash(secret)
      const { linkId } = await alice.api<{ linkId: string }>('POST', '/me/links', { secretHash })

      const phone = new Client(h)
      await expectFailure(
        phone.api('POST', '/link/options', { userId: alice.userId, linkId, secret: randomId(32) }),
        'not_found',
      )
      const { token, options } = await phone.api<{ token: string; options: { challenge: string } }>(
        'POST',
        '/link/options',
        { userId: alice.userId, linkId, secret },
      )
      await phone.api('POST', '/link/verify', {
        userId: alice.userId,
        linkId,
        secret,
        token,
        response: fakeRegistrationResponse(options.challenge),
        deviceLabel: 'Phone',
      })
      const me = await phone.api<MeResponse>('GET', '/me')
      expect(me.userId).toBe(alice.userId)
      expect(me.devices).toHaveLength(2)

      await expectFailure(
        new Client(h).api('POST', '/link/options', { userId: alice.userId, linkId, secret }),
        'not_found',
      )
      await alice.api('DELETE', `/me/devices/${me.deviceId}`)
      await expectFailure(phone.api('GET', '/me'), 'unauthorized')
    })

    it('deletes an account with its memberships and sessions', async () => {
      const h = await setup()
      const { clients, guildId } = await guildWithMembers(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]
      await bob.api('DELETE', '/me')
      await expectFailure(bob.api('GET', '/me'), 'unauthorized')
      const snap = await alice.api<GuildSnapshot>('GET', `/guilds/${guildId}`)
      expect(snap.members.map((m) => m.userId)).toEqual([alice.userId])

      await alice.api('DELETE', '/me')
      const carol = await new Client(h).register('Carol')
      await expectFailure(carol.api('GET', `/guilds/${guildId}`), 'not_found')
    })

    it('pushes channel events to connected guild members', async () => {
      const h = await setup()
      const { clients, guildId, channelId } = await groupWithAll(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]
      const socket = await bob.socket(`/ws/guild/${guildId}`)
      const userSocket = await bob.socket('/ws/user')
      await alice.api('POST', `/channels/${channelId}/messages`, {
        generation: 0,
        epoch: 1,
        data: opaque('live'),
      })
      const event = await socket.next((e) => e.type === 'channel')
      expect(event).toMatchObject({ type: 'channel', channelId, event: { kind: 'message' } })

      await alice.api('PATCH', `/guilds/${guildId}`, { name: 'Neu' })
      await userSocket.next((e) => e.type === 'guild_changed')
      socket.close()
      userSocket.close()

      const stranger = await new Client(h).register('Stranger')
      await expect(stranger.socket(`/ws/guild/${guildId}`)).rejects.toThrow()
    })

    it('runs calls through the media interface and counts usage', async () => {
      const h = await setup()
      const { clients, guildId } = await guildWithMembers(h, ['Alice', 'Bob'])
      const [alice, bob] = clients as [Client, Client]
      const { channelId } = await alice.api<{ channelId: string }>(
        'POST',
        `/guilds/${guildId}/channels`,
        {
          name: 'Lesesaal',
          kind: 'voice',
        },
      )
      const stranger = await new Client(h).register('Stranger')
      await expectFailure(stranger.api('POST', `/calls/${channelId}/join`), 'forbidden')

      const aj = await alice.api<{ sessionId: string; participants: unknown[] }>(
        'POST',
        `/calls/${channelId}/join`,
      )
      expect(aj.participants).toHaveLength(1)
      await alice.api('POST', `/calls/${channelId}/push`, {
        sdp: 'v=0 offer',
        tracks: [{ mid: '0', kind: 'audio' }],
      })
      await bob.api('POST', `/calls/${channelId}/join`)
      await expectFailure(
        bob.api('POST', `/calls/${channelId}/pull`, {
          tracks: [{ deviceId: alice.deviceId, kind: 'video' }],
        }),
        'not_found',
      )
      const pulled = await bob.api<{ tracks: { deviceId: string; kind: string }[] }>(
        'POST',
        `/calls/${channelId}/pull`,
        { tracks: [{ deviceId: alice.deviceId, kind: 'audio' }] },
      )
      expect(pulled.tracks).toEqual([
        expect.objectContaining({ deviceId: alice.deviceId, kind: 'audio' }),
      ])
      await bob.api('POST', `/calls/${channelId}/state`, {
        muted: true,
        camera: false,
        screen: false,
      })
      const hb = await bob.api<{ budgetExceeded: boolean }>('POST', `/calls/${channelId}/heartbeat`)
      expect(hb.budgetExceeded).toBe(false)
      const snap = await alice.api<GuildSnapshot>('GET', `/guilds/${guildId}`)
      expect(snap.calls[channelId]).toEqual([
        expect.objectContaining({ userId: alice.userId, tracks: ['audio'] }),
        expect.objectContaining({ userId: bob.userId, muted: true }),
      ])
      await bob.api('POST', `/calls/${channelId}/leave`)
      await alice.api('POST', `/calls/${channelId}/leave`)
      const after = await alice.api<GuildSnapshot>('GET', `/guilds/${guildId}`)
      expect(after.calls[channelId]).toBeUndefined()
    })

    it('rate limits sign-up attempts per network', async () => {
      const h = await setup()
      const ip = `192.168.${Math.floor(Math.random() * 250)}.7`
      let limited = false
      for (let i = 0; i < 30 && !limited; i++) {
        const res = await h.fetch('/api/v1/auth/login/options', { method: 'POST', body: {}, ip })
        limited = res.status === 429
      }
      expect(limited).toBe(true)
    })
  })
}

async function linkHash(secret: string): Promise<string> {
  const prefix = utf8('exedra link v1')
  const bytes = fromBase64Url(secret)
  const all = new Uint8Array(prefix.length + bytes.length)
  all.set(prefix)
  all.set(bytes, prefix.length)
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', all)))
}
