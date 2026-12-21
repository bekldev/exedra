import {
  type CallParticipant,
  type ChannelKind,
  type CiphersuiteName,
  type DeviceRegistration,
  type HandshakeItem,
  type InvitePreview,
  type MailboxItem,
  type MemberRegistration,
  type MlsStatus,
  type PushPayload,
  type Role,
  type SpaceChannel,
  type SpaceEvent,
  type SpaceInvite,
  type SpaceKind,
  type SpaceMember,
  type SpaceSnapshot,
  type SyncResponse,
  type WelcomeItem,
  DEFAULT_CIPHERSUITE,
  ErrorCode,
  LIMITS,
  SpaceClientEvent,
  fromBase64Url,
  toBase64Url,
} from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import type { SocketAttachment } from '../ports.ts'
import { TokenBuckets, asBytes, asNumber, asString, migrate, one } from '../util.ts'
import { openPushAddress, pushContext } from '../webpush.ts'

/*
 * One actor per space: a guild or a direct message. Members are known only by pseudonyms that
 * are random per space (member ids) and per device (mdids). Names, profiles and channel names
 * are encrypted with the space key. The actor also carries the space's MLS group: it orders
 * commits, hands out key packages and stores welcomes.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS members (member_id TEXT PRIMARY KEY, role TEXT NOT NULL, secret_hash TEXT NOT NULL, signing_key TEXT NOT NULL, mailbox_key TEXT NOT NULL, key_sig TEXT NOT NULL, profile TEXT, invite_hash TEXT, proof TEXT, joined_at INTEGER NOT NULL, left_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS devices (mdid TEXT PRIMARY KEY, member_id TEXT NOT NULL, signature_key TEXT NOT NULL, cert TEXT NOT NULL, created_at INTEGER NOT NULL, removed_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS key_packages (id INTEGER PRIMARY KEY AUTOINCREMENT, mdid TEXT NOT NULL, suite TEXT NOT NULL, data BLOB NOT NULL, last_resort INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS key_packages_mdid ON key_packages (mdid, suite, last_resort)`,
  `CREATE TABLE IF NOT EXISTS mls_devices (mdid TEXT PRIMARY KEY, joined_seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rejoin (mdid TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS missing_kp (mdid TEXT PRIMARY KEY, until INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS handshake (seq INTEGER PRIMARY KEY, generation INTEGER NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, sender_mdid TEXT NOT NULL, data BLOB NOT NULL, welcome BLOB, handover BLOB, key_index INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS welcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, mdid TEXT NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, position INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS invites (code_hash TEXT PRIMARY KEY, preview TEXT NOT NULL, key_index INTEGER NOT NULL, sealed_key TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mailbox (id INTEGER PRIMARY KEY AUTOINCREMENT, to_member TEXT NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS calls (channel_id TEXT PRIMARY KEY, participants TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push (mdid TEXT PRIMARY KEY, address TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_queue (mdid TEXT NOT NULL, channel_id TEXT NOT NULL, PRIMARY KEY (mdid, channel_id))`,
  `CREATE TABLE IF NOT EXISTS mutes (member_id TEXT NOT NULL, channel_id TEXT NOT NULL, PRIMARY KEY (member_id, channel_id))`,
]

const CAN_MANAGE: Role[] = ['owner', 'admin']
const ANY: Role[] = ['owner', 'admin', 'member']
const MAX_ADDS_PER_COMMIT = 50
/** Stands in for a channel id when someone wants to start a direct message. */
const REQUEST = 'request'
const MISSING_KEY_PACKAGE_GRACE_MS = 60_000
const DAY = 86_400_000
/** The free Cloudflare plan allows 50 outgoing requests per event; the rest waits for an alarm. */
const PUSHES_PER_RUN = 40

export interface Who {
  memberId: string
  mdid: string
}

export class SpaceActor {
  private readonly limits = new TokenBuckets(120, 20)
  private readonly wsLimits = new TokenBuckets(30, 5)
  /** The last presence list sent, so that unchanged ones are not sent again. */
  private presence = ''

  /** When a device last got a push for a channel. Losing it only means one more push. */
  private readonly pushedAt = new Map<string, number>()

  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
    migrate(env.sql, SCHEMA)
  }

  // ---------- Metadata ----------

  private meta(key: string): string | undefined {
    return one(this.env.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, key))?.v
  }

  private setMeta(key: string, value: string | number): void {
    this.env.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, key, String(value))
  }

  private num(key: string): number {
    return Number(this.meta(key) ?? 0)
  }

  private spaceId(): string {
    const id = this.meta('space_id')
    if (!id) fail(ErrorCode.notFound)
    return id
  }

  private kind(): SpaceKind {
    return (this.meta('kind') ?? 'guild') as SpaceKind
  }

  private suite(): CiphersuiteName {
    return (this.meta('suite') ?? DEFAULT_CIPHERSUITE) as CiphersuiteName
  }

  private now(): number {
    return this.env.clock.now()
  }

  // ---------- Members and devices ----------

  private currentMemberCount(): number {
    return asNumber(
      one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM members WHERE left_at IS NULL`))?.n,
    )
  }

  private roleOf(memberId: string): Role | null {
    const row = one(
      this.env.sql.exec(
        `SELECT role FROM members WHERE member_id = ? AND left_at IS NULL`,
        memberId,
      ),
    )
    return row ? (asString(row.role) as Role) : null
  }

  /** Checks that the token's member and device are still part of the space. */
  private requireMember(who: Who, allowed: Role[] = ANY): Role {
    this.spaceId()
    const role = this.roleOf(who.memberId)
    if (!role) fail(ErrorCode.forbidden)
    const device = one(
      this.env.sql.exec(
        `SELECT 1 FROM devices WHERE mdid = ? AND member_id = ? AND removed_at IS NULL`,
        who.mdid,
        who.memberId,
      ),
    )
    if (!device) fail(ErrorCode.forbidden)
    if (!this.limits.take(who.memberId, this.now())) fail(ErrorCode.rateLimited)
    if (!allowed.includes(role)) fail(ErrorCode.forbidden)
    return role
  }

  private requireGuild(): void {
    if (this.kind() !== 'guild') fail(ErrorCode.badRequest)
  }

  private insertMember(
    m: MemberRegistration,
    role: Role,
    join: { invite?: string; proof?: string },
  ) {
    if (one(this.env.sql.exec(`SELECT 1 FROM members WHERE member_id = ?`, m.memberId))) {
      fail(ErrorCode.conflict)
    }
    this.env.sql.exec(
      `INSERT INTO members (member_id, role, secret_hash, signing_key, mailbox_key, key_sig, profile, invite_hash, proof, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      m.memberId,
      role,
      m.secretHash,
      m.signingKey,
      m.mailboxKey,
      m.keySig,
      m.profile ?? null,
      join.invite ?? null,
      join.proof ?? null,
      this.now(),
    )
  }

  private insertDevice(memberId: string, d: DeviceRegistration): void {
    const existing = one(
      this.env.sql.exec(`SELECT member_id, removed_at FROM devices WHERE mdid = ?`, d.mdid),
    )
    if (existing) {
      // A device that lost its local state registers again with new keys and rejoins the group.
      if (asString(existing.member_id) !== memberId || existing.removed_at !== null) {
        fail(ErrorCode.conflict)
      }
      this.env.sql.exec(
        `UPDATE devices SET signature_key = ?, cert = ? WHERE mdid = ?`,
        d.signatureKey,
        d.cert,
        d.mdid,
      )
      this.env.sql.exec(`DELETE FROM key_packages WHERE mdid = ?`, d.mdid)
      if (one(this.env.sql.exec(`SELECT 1 FROM mls_devices WHERE mdid = ?`, d.mdid))) {
        this.env.sql.exec(`INSERT OR IGNORE INTO rejoin (mdid) VALUES (?)`, d.mdid)
      }
    } else {
      const count = asNumber(
        one(
          this.env.sql.exec(
            `SELECT COUNT(*) AS n FROM devices WHERE member_id = ? AND removed_at IS NULL`,
            memberId,
          ),
        )?.n,
      )
      if (count >= LIMITS.devicesPerAccount) fail(ErrorCode.limitReached)
      this.env.sql.exec(
        `INSERT INTO devices (mdid, member_id, signature_key, cert, created_at, removed_at) VALUES (?, ?, ?, ?, ?, NULL)`,
        d.mdid,
        memberId,
        d.signatureKey,
        d.cert,
        this.now(),
      )
    }
    this.storeKeyPackages(d.mdid, d.keyPackages)
  }

  private storeKeyPackages(
    mdid: string,
    items: { ciphersuite: CiphersuiteName; data: string; lastResort: boolean }[],
  ): void {
    const total = asNumber(
      one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM key_packages WHERE mdid = ?`, mdid))?.n,
    )
    if (total + items.length > LIMITS.keyPackagesPerDevice) fail(ErrorCode.limitReached)
    for (const item of items) {
      if (item.lastResort) {
        this.env.sql.exec(
          `DELETE FROM key_packages WHERE mdid = ? AND suite = ? AND last_resort = 1`,
          mdid,
          item.ciphersuite,
        )
      }
      this.env.sql.exec(
        `INSERT INTO key_packages (mdid, suite, data, last_resort) VALUES (?, ?, ?, ?)`,
        mdid,
        item.ciphersuite,
        fromBase64Url(item.data),
        item.lastResort ? 1 : 0,
      )
    }
  }

  private dropDevice(mdid: string): void {
    this.env.sql.exec(
      `UPDATE devices SET removed_at = ? WHERE mdid = ? AND removed_at IS NULL`,
      this.now(),
      mdid,
    )
    this.env.sql.exec(`DELETE FROM key_packages WHERE mdid = ?`, mdid)
    this.env.sql.exec(`DELETE FROM welcomes WHERE mdid = ?`, mdid)
    this.env.sql.exec(`DELETE FROM missing_kp WHERE mdid = ?`, mdid)
    this.dropPush(mdid)
  }

  // ---------- Lifecycle ----------

  async create(input: {
    spaceId: string
    kind: SpaceKind
    name?: string | undefined
    ciphersuite: CiphersuiteName
    member: MemberRegistration
    device: DeviceRegistration
    channels: { id: string; kind: ChannelKind; name?: string | undefined }[]
    joinSecretHash?: string | undefined
  }): Promise<void> {
    if (this.meta('space_id')) fail(ErrorCode.conflict)
    if (input.kind === 'dm' && (!input.joinSecretHash || input.channels.length !== 1)) {
      fail(ErrorCode.badRequest)
    }
    if (new Set(input.channels.map((c) => c.id)).size !== input.channels.length) {
      fail(ErrorCode.badRequest)
    }
    for (const c of input.channels) {
      await this.env.directory
        .channel(c.id)
        .setup({ spaceId: input.spaceId, channelId: c.id, kind: c.kind })
    }
    this.env.sql.transaction(() => {
      if (this.meta('space_id')) fail(ErrorCode.conflict)
      this.setMeta('space_id', input.spaceId)
      this.setMeta('kind', input.kind)
      if (input.name) this.setMeta('name', input.name)
      if (input.joinSecretHash) this.setMeta('join_secret_hash', input.joinSecretHash)
      this.setMeta('generation', 0)
      this.setMeta('suite', input.ciphersuite)
      this.setMeta('initialized', 1)
      this.setMeta('epoch', 0)
      this.setMeta('key_index', 0)
      this.setMeta('rotation_needed', 0)
      this.setMeta('last_seq', 0)
      this.insertMember(input.member, 'owner', {})
      this.insertDevice(input.member.memberId, input.device)
      this.env.sql.exec(
        `INSERT INTO mls_devices (mdid, joined_seq) VALUES (?, 0)`,
        input.device.mdid,
      )
      input.channels.forEach((c, position) => {
        this.env.sql.exec(
          `INSERT INTO channels (id, kind, name, position) VALUES (?, ?, ?, ?)`,
          c.id,
          c.kind,
          c.name ?? null,
          position,
        )
      })
    })
    this.env.scheduler.setAlarm(this.now() + DAY)
  }

  /** Checks a member secret before the API issues a member token. */
  auth(input: { memberId: string; secretHash: string; mdid: string }): void {
    this.spaceId()
    const row = one(
      this.env.sql.exec(
        `SELECT secret_hash FROM members WHERE member_id = ? AND left_at IS NULL`,
        input.memberId,
      ),
    )
    if (!row || asString(row.secret_hash) !== input.secretHash) fail(ErrorCode.unauthorized)
    const device = one(
      this.env.sql.exec(
        `SELECT 1 FROM devices WHERE mdid = ? AND member_id = ? AND removed_at IS NULL`,
        input.mdid,
        input.memberId,
      ),
    )
    // The secret is proven, so saying that only this device is missing reveals nothing.
    if (!device) fail(ErrorCode.forbidden)
  }

  /** Another device of an existing member joins the space. */
  registerDevice(input: { memberId: string; secretHash: string; device: DeviceRegistration }) {
    this.spaceId()
    const row = one(
      this.env.sql.exec(
        `SELECT secret_hash FROM members WHERE member_id = ? AND left_at IS NULL`,
        input.memberId,
      ),
    )
    if (!row || asString(row.secret_hash) !== input.secretHash) fail(ErrorCode.unauthorized)
    this.env.sql.transaction(() => this.insertDevice(input.memberId, input.device))
    this.broadcast({ v: 2, type: 'space_changed' })
    this.broadcast({ v: 2, type: 'sync' })
  }

  async removeDevice(input: Who & { target: string }): Promise<void> {
    this.requireMember(input)
    const row = one(
      this.env.sql.exec(
        `SELECT member_id FROM devices WHERE mdid = ? AND removed_at IS NULL`,
        input.target,
      ),
    )
    if (!row) fail(ErrorCode.notFound)
    if (asString(row.member_id) !== input.memberId) fail(ErrorCode.forbidden)
    this.env.sql.transaction(() => {
      this.dropDevice(input.target)
      // The device had every space key through the keyring, so new content needs a new key.
      this.setMeta('rotation_needed', 1)
    })
    this.env.sockets.close((a) => a.device === input.target, 4001, 'revoked')
    await this.dropCallParticipants([input.target])
    this.resetIfOrphaned()
    this.broadcast({ v: 2, type: 'space_changed' })
    this.broadcast({ v: 2, type: 'sync' })
  }

  snapshot(input: Who): SpaceSnapshot {
    this.requireMember(input)
    this.resetIfOrphaned()
    const calls: Record<string, CallParticipant[]> = {}
    for (const row of this.env.sql.exec(`SELECT channel_id, participants FROM calls`)) {
      calls[asString(row.channel_id)] = JSON.parse(asString(row.participants)) as CallParticipant[]
    }
    const devices = new Map<string, SpaceMember['devices']>()
    for (const r of this.env.sql.exec(
      `SELECT mdid, member_id, signature_key, cert, created_at, removed_at FROM devices ORDER BY created_at`,
    )) {
      const list = devices.get(asString(r.member_id)) ?? []
      list.push({
        mdid: asString(r.mdid),
        signatureKey: asString(r.signature_key),
        cert: asString(r.cert),
        createdAt: asNumber(r.created_at),
        removed: r.removed_at !== null,
      })
      devices.set(asString(r.member_id), list)
    }
    const members: SpaceMember[] = this.env.sql
      .exec(
        `SELECT member_id, role, signing_key, mailbox_key, key_sig, profile, invite_hash, proof, joined_at, left_at FROM members ORDER BY joined_at`,
      )
      .map((r) => ({
        memberId: asString(r.member_id),
        role: asString(r.role) as Role,
        signingKey: asString(r.signing_key),
        mailboxKey: asString(r.mailbox_key),
        keySig: asString(r.key_sig),
        profile: typeof r.profile === 'string' ? r.profile : null,
        left: r.left_at !== null,
        joinedAt: asNumber(r.joined_at),
        devices: devices.get(asString(r.member_id)) ?? [],
        join:
          typeof r.proof === 'string'
            ? { invite: typeof r.invite_hash === 'string' ? r.invite_hash : null, proof: r.proof }
            : null,
      }))
    const channels: SpaceChannel[] = this.env.sql
      .exec(`SELECT id, kind, name, position FROM channels ORDER BY position`)
      .map((r) => ({
        id: asString(r.id),
        kind: asString(r.kind) as ChannelKind,
        name: typeof r.name === 'string' ? r.name : null,
        position: asNumber(r.position),
      }))
    const invites: SpaceInvite[] = this.env.sql
      .exec(`SELECT code_hash, key_index, sealed_key, expires_at FROM invites ORDER BY expires_at`)
      .map((r) => ({
        codeHash: asString(r.code_hash),
        sealedKey: { keyIndex: asNumber(r.key_index), data: asString(r.sealed_key) },
        expiresAt: asNumber(r.expires_at),
      }))
    return {
      spaceId: this.spaceId(),
      kind: this.kind(),
      name: this.meta('name') ?? null,
      myMemberId: input.memberId,
      myMdid: input.mdid,
      members,
      channels,
      invites,
      calls,
      push: !!one(this.env.sql.exec(`SELECT 1 FROM push WHERE mdid = ?`, input.mdid)),
      muted: this.env.sql
        .exec(`SELECT channel_id FROM mutes WHERE member_id = ?`, input.memberId)
        .map((r) => asString(r.channel_id)),
      mls: this.mlsStatus(input.mdid),
    }
  }

  rename(input: Who & { name: string }): void {
    this.requireMember(input, CAN_MANAGE)
    this.requireGuild()
    this.setMeta('name', input.name)
    this.broadcast({ v: 2, type: 'space_changed' })
  }

  setProfile(input: Who & { profile: string }): void {
    this.requireMember(input)
    this.env.sql.exec(
      `UPDATE members SET profile = ? WHERE member_id = ?`,
      input.profile,
      input.memberId,
    )
    this.broadcast({ v: 2, type: 'space_changed' })
  }

  rotateSecret(input: Who & { from: string; secretHash: string }): void {
    this.requireMember(input)
    const row = one(
      this.env.sql.exec(`SELECT secret_hash FROM members WHERE member_id = ?`, input.memberId),
    )
    if (asString(row?.secret_hash) !== input.from) fail(ErrorCode.conflict)
    this.env.sql.exec(
      `UPDATE members SET secret_hash = ? WHERE member_id = ?`,
      input.secretHash,
      input.memberId,
    )
  }

  async destroy(input: Who): Promise<void> {
    this.requireMember(input, ['owner'])
    await this.destroyAll()
  }

  private async destroyAll(): Promise<void> {
    const channels = this.env.sql.exec(`SELECT id FROM channels`).map((r) => asString(r.id))
    this.broadcast({ v: 2, type: 'space_removed' })
    this.env.sockets.close(() => true, 4004, 'space removed')
    await Promise.all(channels.map((c) => this.env.directory.channel(c).destroy()))
    await this.env.sql.deleteAll()
  }

  // ---------- Joining ----------

  private validInvite(codeHash: string): { expiresAt: number } {
    const row = one(
      this.env.sql.exec(`SELECT expires_at FROM invites WHERE code_hash = ?`, codeHash),
    )
    if (!row) fail(ErrorCode.notFound)
    const expiresAt = asNumber(row.expires_at)
    if (expiresAt < this.now()) fail(ErrorCode.expired)
    return { expiresAt }
  }

  createInvite(
    input: Who & {
      codeHash: string
      ttlSeconds: number
      preview: string
      sealedKey: { keyIndex: number; data: string }
    },
  ): { expiresAt: number } {
    this.requireMember(input, CAN_MANAGE)
    this.requireGuild()
    const now = this.now()
    this.env.sql.exec(
      `DELETE FROM invites WHERE expires_at < ?`,
      now - this.env.config.inviteRetentionMs,
    )
    const expiresAt = now + input.ttlSeconds * 1000
    this.env.sql.exec(
      `INSERT INTO invites (code_hash, preview, key_index, sealed_key, expires_at) VALUES (?, ?, ?, ?, ?)`,
      input.codeHash,
      input.preview,
      input.sealedKey.keyIndex,
      input.sealedKey.data,
      expiresAt,
    )
    this.broadcast({ v: 2, type: 'space_changed' })
    return { expiresAt }
  }

  previewInvite(input: { codeHash: string }): InvitePreview {
    this.spaceId()
    const { expiresAt } = this.validInvite(input.codeHash)
    const row = one(
      this.env.sql.exec(`SELECT preview FROM invites WHERE code_hash = ?`, input.codeHash),
    )
    return { preview: asString(row?.preview), memberCount: this.currentMemberCount(), expiresAt }
  }

  acceptInvite(input: {
    codeHash: string
    member: MemberRegistration
    device: DeviceRegistration
    proof: string
  }): void {
    this.spaceId()
    this.requireGuild()
    this.env.sql.transaction(() => {
      this.validInvite(input.codeHash)
      if (this.currentMemberCount() >= LIMITS.membersPerGuild) fail(ErrorCode.limitReached)
      this.insertMember(input.member, 'member', { invite: input.codeHash, proof: input.proof })
      this.insertDevice(input.member.memberId, input.device)
    })
    this.broadcast({ v: 2, type: 'space_changed' })
    this.broadcast({ v: 2, type: 'sync' })
  }

  /** The second person joins a direct message with the one-time secret from their invitation. */
  joinDm(input: {
    joinSecretHash: string
    member: MemberRegistration
    device: DeviceRegistration
    proof: string
  }): void {
    this.spaceId()
    if (this.kind() !== 'dm') fail(ErrorCode.badRequest)
    this.env.sql.transaction(() => {
      const expected = this.meta('join_secret_hash')
      if (!expected || expected !== input.joinSecretHash) fail(ErrorCode.notFound)
      if (this.currentMemberCount() >= 2) fail(ErrorCode.limitReached)
      this.env.sql.exec(`DELETE FROM meta WHERE k = 'join_secret_hash'`)
      this.insertMember(input.member, 'member', { proof: input.proof })
      this.insertDevice(input.member.memberId, input.device)
    })
    this.broadcast({ v: 2, type: 'space_changed' })
    this.broadcast({ v: 2, type: 'sync' })
  }

  // ---------- Roles and removal ----------

  setRole(input: Who & { targetId: string; role: 'admin' | 'member' }): void {
    this.requireMember(input, ['owner'])
    this.requireGuild()
    const target = this.roleOf(input.targetId)
    if (!target) fail(ErrorCode.notFound)
    if (target === 'owner') fail(ErrorCode.forbidden)
    this.env.sql.exec(`UPDATE members SET role = ? WHERE member_id = ?`, input.role, input.targetId)
    this.broadcast({ v: 2, type: 'space_changed' })
  }

  async kick(input: Who & { targetId: string }): Promise<void> {
    const actor = this.requireMember(input, CAN_MANAGE)
    this.requireGuild()
    const target = this.roleOf(input.targetId)
    if (!target) fail(ErrorCode.notFound)
    if (target === 'owner' || input.targetId === input.memberId) fail(ErrorCode.forbidden)
    if (actor === 'admin' && target !== 'member') fail(ErrorCode.forbidden)
    await this.removeMember(input.targetId)
  }

  async leave(input: Who): Promise<void> {
    const role = this.requireMember(input)
    if (role === 'owner') {
      const successor = one(
        this.env.sql.exec(
          `SELECT member_id FROM members WHERE member_id != ? AND left_at IS NULL ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at LIMIT 1`,
          input.memberId,
        ),
      )
      if (!successor) {
        await this.destroyAll()
        return
      }
      this.env.sql.exec(
        `UPDATE members SET role = 'owner' WHERE member_id = ?`,
        asString(successor.member_id),
      )
    }
    await this.removeMember(input.memberId)
  }

  /**
   * Former members stay listed without their secret, so their old messages keep a name and a
   * key to check signatures against. Their devices leave the MLS group with the next commit.
   */
  private async removeMember(memberId: string): Promise<void> {
    const mdids = this.env.sql
      .exec(`SELECT mdid FROM devices WHERE member_id = ? AND removed_at IS NULL`, memberId)
      .map((r) => asString(r.mdid))
    this.env.sql.transaction(() => {
      this.env.sql.exec(
        `UPDATE members SET left_at = ?, secret_hash = '' WHERE member_id = ?`,
        this.now(),
        memberId,
      )
      for (const mdid of mdids) this.dropDevice(mdid)
      this.env.sql.exec(`DELETE FROM mailbox WHERE to_member = ?`, memberId)
      this.env.sql.exec(`DELETE FROM mutes WHERE member_id = ?`, memberId)
      this.setMeta('rotation_needed', 1)
    })
    this.env.sockets.send({ v: 2, type: 'space_removed' }, (a) => a.subject === memberId)
    this.env.sockets.close((a) => a.subject === memberId, 4003, 'removed')
    await this.dropCallParticipants(mdids)
    this.resetIfOrphaned()
    this.broadcast({ v: 2, type: 'space_changed' })
    this.broadcast({ v: 2, type: 'sync' })
  }

  // ---------- Channels ----------

  async createChannel(
    input: Who & { channelId: string; kind: ChannelKind; name: string },
  ): Promise<void> {
    this.requireMember(input, CAN_MANAGE)
    this.requireGuild()
    const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM channels`))?.n)
    if (count >= LIMITS.channelsPerSpace) fail(ErrorCode.limitReached)
    if (one(this.env.sql.exec(`SELECT 1 FROM channels WHERE id = ?`, input.channelId))) {
      fail(ErrorCode.conflict)
    }
    await this.env.directory
      .channel(input.channelId)
      .setup({ spaceId: this.spaceId(), channelId: input.channelId, kind: input.kind })
    const position =
      asNumber(one(this.env.sql.exec(`SELECT MAX(position) AS p FROM channels`))?.p) + 1
    this.env.sql.exec(
      `INSERT INTO channels (id, kind, name, position) VALUES (?, ?, ?, ?)`,
      input.channelId,
      input.kind,
      input.name,
      position,
    )
    this.broadcast({ v: 2, type: 'space_changed' })
  }

  renameChannel(input: Who & { channelId: string; name: string }): void {
    this.requireMember(input, CAN_MANAGE)
    this.requireGuild()
    if (!this.channelKind(input.channelId)) fail(ErrorCode.notFound)
    this.env.sql.exec(`UPDATE channels SET name = ? WHERE id = ?`, input.name, input.channelId)
    this.broadcast({ v: 2, type: 'space_changed' })
  }

  async deleteChannel(input: Who & { channelId: string }): Promise<void> {
    this.requireMember(input, CAN_MANAGE)
    this.requireGuild()
    if (!this.channelKind(input.channelId)) fail(ErrorCode.notFound)
    const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM channels`))?.n)
    if (count <= 1) fail(ErrorCode.forbidden)
    this.env.sql.exec(`DELETE FROM channels WHERE id = ?`, input.channelId)
    this.env.sql.exec(`DELETE FROM calls WHERE channel_id = ?`, input.channelId)
    this.env.sql.exec(`DELETE FROM mutes WHERE channel_id = ?`, input.channelId)
    this.env.sql.exec(`DELETE FROM push_queue WHERE channel_id = ?`, input.channelId)
    await this.env.directory.channel(input.channelId).destroy()
    this.broadcast({ v: 2, type: 'space_changed' })
  }

  private channelKind(channelId: string): ChannelKind | null {
    const row = one(this.env.sql.exec(`SELECT kind FROM channels WHERE id = ?`, channelId))
    return row ? (asString(row.kind) as ChannelKind) : null
  }

  /**
   * Gate for every channel request. With `keyIndex`, also checks that a write uses the current
   * space key and that no key rotation is outstanding, so removed members cannot read it.
   */
  authorizeChannel(input: Who & { channelId: string; keyIndex?: number | undefined }): {
    kind: ChannelKind
    role: Role
  } {
    const role = this.requireMember(input)
    const kind = this.channelKind(input.channelId)
    if (!kind) fail(ErrorCode.notFound)
    if (input.keyIndex !== undefined) {
      if (this.num('rotation_needed') === 1) fail(ErrorCode.syncRequired)
      if (input.keyIndex !== this.num('key_index')) fail(ErrorCode.staleEpoch)
    }
    return { kind, role }
  }

  // ---------- MLS group ----------

  private expectedDevices(): Map<string, string> {
    const map = new Map<string, string>()
    for (const row of this.env.sql.exec(
      `SELECT d.mdid, d.member_id FROM devices d JOIN members m ON m.member_id = d.member_id WHERE d.removed_at IS NULL AND m.left_at IS NULL`,
    )) {
      map.set(asString(row.mdid), asString(row.member_id))
    }
    return map
  }

  private mlsDevices(): Map<string, number> {
    const map = new Map<string, number>()
    for (const row of this.env.sql.exec(`SELECT mdid, joined_seq FROM mls_devices`)) {
      map.set(asString(row.mdid), asNumber(row.joined_seq))
    }
    return map
  }

  private rejoinSet(): Set<string> {
    return new Set(this.env.sql.exec(`SELECT mdid FROM rejoin`).map((r) => asString(r.mdid)))
  }

  private pendingRemoves(): string[] {
    const expected = this.expectedDevices()
    const rejoin = this.rejoinSet()
    return [...this.mlsDevices().keys()].filter((d) => !expected.has(d) || rejoin.has(d))
  }

  private pendingAdds(): string[] {
    const current = this.mlsDevices()
    return [...this.expectedDevices().keys()].filter((d) => !current.has(d))
  }

  private mlsStatus(mdid: string): MlsStatus {
    return {
      generation: this.num('generation'),
      ciphersuite: this.suite(),
      initialized: this.num('initialized') === 1,
      epoch: this.num('epoch'),
      keyIndex: this.num('key_index'),
      rotationNeeded: this.num('rotation_needed') === 1,
      lastSeq: this.num('last_seq'),
      inGroup: this.mlsDevices().has(mdid),
      pendingAdds: this.pendingAdds().length,
      pendingRemoves: this.pendingRemoves().length,
    }
  }

  private requireInGroup(mdid: string): void {
    if (!one(this.env.sql.exec(`SELECT 1 FROM mls_devices WHERE mdid = ?`, mdid))) {
      fail(ErrorCode.syncRequired)
    }
  }

  /** A group nobody can extend any more starts over with a new generation. */
  private resetIfOrphaned(): void {
    if (this.num('initialized') !== 1) return
    const expected = this.expectedDevices()
    const rejoin = this.rejoinSet()
    const usable = [...this.mlsDevices().keys()].filter((d) => expected.has(d) && !rejoin.has(d))
    if (usable.length === 0 && expected.size > 0) this.startGeneration(this.suite(), '')
  }

  private startGeneration(suite: CiphersuiteName, senderMdid: string): void {
    const generation = this.num('generation') + 1
    this.env.sql.transaction(() => {
      const seq = this.num('last_seq') + 1
      this.env.sql.exec(
        `INSERT INTO handshake (seq, generation, epoch, kind, sender_mdid, data, welcome, handover, key_index, created_at) VALUES (?, ?, 0, 'reset', ?, ?, NULL, NULL, ?, ?)`,
        seq,
        generation,
        senderMdid,
        new Uint8Array(0),
        this.num('key_index'),
        this.now(),
      )
      this.setMeta('last_seq', seq)
      this.setMeta('generation', generation)
      this.setMeta('suite', suite)
      this.setMeta('initialized', 0)
      this.setMeta('epoch', 0)
      this.env.sql.exec(`DELETE FROM mls_devices`)
      this.env.sql.exec(`DELETE FROM rejoin`)
      this.env.sql.exec(`DELETE FROM missing_kp`)
      this.env.sql.exec(`DELETE FROM welcomes`)
    })
    this.broadcast({ v: 2, type: 'handshake', seq: this.num('last_seq') })
  }

  uploadKeyPackages(
    input: Who & {
      keyPackages: { ciphersuite: CiphersuiteName; data: string; lastResort: boolean }[]
      replace?: boolean
    },
  ): { counts: Record<string, number> } {
    this.requireMember(input)
    this.env.sql.transaction(() => {
      if (input.replace) this.env.sql.exec(`DELETE FROM key_packages WHERE mdid = ?`, input.mdid)
      this.storeKeyPackages(input.mdid, input.keyPackages)
    })
    this.broadcast({ v: 2, type: 'sync' })
    return this.keyPackageCounts(input)
  }

  keyPackageCounts(input: Who): { counts: Record<string, number> } {
    this.requireMember(input)
    const counts: Record<string, number> = {}
    for (const row of this.env.sql.exec(
      `SELECT suite, COUNT(*) AS n FROM key_packages WHERE mdid = ? AND last_resort = 0 GROUP BY suite`,
      input.mdid,
    )) {
      counts[asString(row.suite)] = asNumber(row.n)
    }
    return { counts }
  }

  /** Hands out one key package. One-time packages are deleted, the last-resort one is kept. */
  private claimKeyPackage(mdid: string, suite: CiphersuiteName): string | null {
    const row = one(
      this.env.sql.exec(
        `SELECT id, data, last_resort FROM key_packages WHERE mdid = ? AND suite = ? ORDER BY last_resort ASC, id ASC LIMIT 1`,
        mdid,
        suite,
      ),
    )
    if (!row) return null
    if (asNumber(row.last_resort) === 0) {
      this.env.sql.exec(`DELETE FROM key_packages WHERE id = ?`, asNumber(row.id))
    }
    return toBase64Url(asBytes(row.data))
  }

  initGroup(input: Who & { generation: number; ciphersuite: CiphersuiteName }): MlsStatus {
    this.requireMember(input)
    this.env.sql.transaction(() => {
      if (input.generation !== this.num('generation')) fail(ErrorCode.staleEpoch)
      if (this.num('initialized') === 1) fail(ErrorCode.conflict)
      if (input.ciphersuite !== this.suite()) fail(ErrorCode.badRequest)
      this.setMeta('initialized', 1)
      this.setMeta('epoch', 0)
      this.env.sql.exec(
        `INSERT INTO mls_devices (mdid, joined_seq) VALUES (?, ?)`,
        input.mdid,
        this.num('last_seq'),
      )
    })
    this.broadcast({ v: 2, type: 'sync' })
    return this.mlsStatus(input.mdid)
  }

  sync(input: Who): SyncResponse {
    this.requireMember(input)
    this.requireInGroup(input.mdid)
    const expected = this.expectedDevices()
    const suite = this.suite()
    const now = this.now()
    const removes = this.pendingRemoves().map((mdid) => ({
      mdid,
      memberId: asString(
        one(this.env.sql.exec(`SELECT member_id FROM devices WHERE mdid = ?`, mdid))?.member_id,
      ),
    }))
    const skipped = new Set(
      this.env.sql
        .exec(`SELECT mdid FROM missing_kp WHERE until > ?`, now)
        .map((r) => asString(r.mdid)),
    )
    const addIds = this.pendingAdds()
      .filter((d) => !skipped.has(d))
      .slice(0, MAX_ADDS_PER_COMMIT)
    const adds: SyncResponse['adds'] = []
    const missing: string[] = []
    this.env.sql.transaction(() => {
      for (const mdid of addIds) {
        const keyPackage = this.claimKeyPackage(mdid, suite)
        if (keyPackage) {
          this.env.sql.exec(`DELETE FROM missing_kp WHERE mdid = ?`, mdid)
          adds.push({ memberId: expected.get(mdid)!, mdid, keyPackage })
        } else {
          missing.push(mdid)
          this.env.sql.exec(
            `INSERT OR REPLACE INTO missing_kp (mdid, until) VALUES (?, ?)`,
            mdid,
            now + MISSING_KEY_PACKAGE_GRACE_MS,
          )
        }
      }
    })
    return {
      generation: this.num('generation'),
      epoch: this.num('epoch'),
      keyIndex: this.num('key_index'),
      rotationNeeded: this.num('rotation_needed') === 1,
      adds,
      removes,
      missingKeyPackages: missing,
    }
  }

  commit(
    input: Who & {
      generation: number
      epoch: number
      commit: string
      welcome?: string | undefined
      handover: string
      keyIndex: number
      added: string[]
      removed: string[]
    },
  ): { seq: number; epoch: number } {
    this.requireMember(input)
    const result = this.env.sql.transaction(() => {
      this.requireInGroup(input.mdid)
      if (input.generation !== this.num('generation') || input.epoch !== this.num('epoch')) {
        fail(ErrorCode.staleEpoch)
      }
      const adds = new Set(this.pendingAdds())
      const removes = new Set(this.pendingRemoves())
      if (input.added.some((d) => !adds.has(d))) fail(ErrorCode.badRequest)
      if (input.removed.some((d) => !removes.has(d) || d === input.mdid)) fail(ErrorCode.badRequest)
      if (new Set(input.added).size !== input.added.length) fail(ErrorCode.badRequest)
      if (input.added.length > 0 && !input.welcome) fail(ErrorCode.badRequest)
      const keyIndex = this.num('key_index')
      // Removing anyone requires a new space key; anyone may also rotate voluntarily.
      const rotate = this.num('rotation_needed') === 1 || input.removed.length > 0
      const allowed = rotate ? [keyIndex + 1] : [keyIndex, keyIndex + 1]
      if (!allowed.includes(input.keyIndex)) fail(ErrorCode.badRequest)

      const seq = this.num('last_seq') + 1
      const epoch = input.epoch + 1
      this.env.sql.exec(
        `INSERT INTO handshake (seq, generation, epoch, kind, sender_mdid, data, welcome, handover, key_index, created_at) VALUES (?, ?, ?, 'commit', ?, ?, ?, ?, ?, ?)`,
        seq,
        input.generation,
        input.epoch,
        input.mdid,
        fromBase64Url(input.commit),
        input.welcome ? fromBase64Url(input.welcome) : null,
        fromBase64Url(input.handover),
        input.keyIndex,
        this.now(),
      )
      this.setMeta('last_seq', seq)
      this.setMeta('epoch', epoch)
      this.setMeta('key_index', input.keyIndex)
      for (const d of input.removed) {
        this.env.sql.exec(`DELETE FROM mls_devices WHERE mdid = ?`, d)
        this.env.sql.exec(`DELETE FROM rejoin WHERE mdid = ?`, d)
      }
      for (const d of input.added) {
        this.env.sql.exec(`INSERT INTO mls_devices (mdid, joined_seq) VALUES (?, ?)`, d, seq)
        this.env.sql.exec(
          `INSERT INTO welcomes (mdid, seq, created_at) VALUES (?, ?, ?)`,
          d,
          seq,
          this.now(),
        )
      }
      if (input.keyIndex === keyIndex + 1 && this.pendingRemoves().length === 0) {
        this.setMeta('rotation_needed', 0)
      }
      return { seq, epoch }
    })
    this.broadcast({ v: 2, type: 'handshake', seq: result.seq })
    if (input.added.length > 0) {
      const added = new Set(input.added)
      this.env.sockets.send({ v: 2, type: 'welcome' }, (a) => added.has(a.device))
    }
    return result
  }

  /** Commits and resets after `after`, in order, so a device can catch up with the group. */
  handshake(input: Who & { after: number }): { items: HandshakeItem[]; lastSeq: number } {
    this.requireMember(input)
    const rows = this.env.sql.exec(
      `SELECT seq, generation, epoch, kind, sender_mdid, data, handover, key_index, created_at FROM handshake WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
      input.after,
      LIMITS.messagesPerPage,
    )
    return {
      items: rows.map((r) => ({
        seq: asNumber(r.seq),
        generation: asNumber(r.generation),
        epoch: asNumber(r.epoch),
        kind: asString(r.kind) as HandshakeItem['kind'],
        senderMdid: asString(r.sender_mdid),
        data: toBase64Url(asBytes(r.data)),
        handover: r.handover instanceof Uint8Array ? toBase64Url(r.handover) : null,
        keyIndex: asNumber(r.key_index),
        ts: asNumber(r.created_at),
      })),
      lastSeq: this.num('last_seq'),
    }
  }

  listWelcomes(input: Who): { welcomes: WelcomeItem[] } {
    this.requireMember(input)
    return {
      welcomes: this.env.sql
        .exec(
          `SELECT w.id, w.seq, h.generation, h.welcome, h.handover FROM welcomes w JOIN handshake h ON h.seq = w.seq WHERE w.mdid = ? AND h.welcome IS NOT NULL ORDER BY w.id`,
          input.mdid,
        )
        .map((r) => ({
          id: asNumber(r.id),
          seq: asNumber(r.seq),
          generation: asNumber(r.generation),
          data: toBase64Url(asBytes(r.welcome)),
          handover: r.handover instanceof Uint8Array ? toBase64Url(r.handover) : null,
        })),
    }
  }

  deleteWelcome(input: Who & { id: number }): void {
    this.requireMember(input)
    this.env.sql.exec(`DELETE FROM welcomes WHERE id = ? AND mdid = ?`, input.id, input.mdid)
  }

  /** Starts a new MLS group, for example to move the space to another ciphersuite. */
  resetGroup(input: Who & { ciphersuite: CiphersuiteName }): MlsStatus {
    this.requireMember(input, this.kind() === 'dm' ? ANY : CAN_MANAGE)
    this.startGeneration(input.ciphersuite, input.mdid)
    this.broadcast({ v: 2, type: 'sync' })
    return this.mlsStatus(input.mdid)
  }

  /** A device that lost its group state asks to be removed and added again. */
  rejoin(input: Who): MlsStatus {
    this.requireMember(input)
    if (this.mlsDevices().has(input.mdid)) {
      this.env.sql.exec(`INSERT OR IGNORE INTO rejoin (mdid) VALUES (?)`, input.mdid)
    }
    this.resetIfOrphaned()
    this.broadcast({ v: 2, type: 'sync' })
    return this.mlsStatus(input.mdid)
  }

  // ---------- Mailbox ----------

  postMailbox(input: Who & { to: string; data: string }): void {
    this.requireMember(input)
    if (!this.roleOf(input.to) || input.to === input.memberId) fail(ErrorCode.notFound)
    const count = asNumber(
      one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM mailbox WHERE to_member = ?`, input.to))?.n,
    )
    if (count >= LIMITS.mailboxItemsPerMember) fail(ErrorCode.limitReached)
    this.env.sql.exec(
      `INSERT INTO mailbox (to_member, data, created_at) VALUES (?, ?, ?)`,
      input.to,
      fromBase64Url(input.data),
      this.now(),
    )
    this.env.sockets.send({ v: 2, type: 'mailbox' }, (a) => a.subject === input.to)
    this.notify(REQUEST, (memberId) => memberId === input.to)
  }

  listMailbox(input: Who): { items: MailboxItem[] } {
    this.requireMember(input)
    return {
      items: this.env.sql
        .exec(
          `SELECT id, data, created_at FROM mailbox WHERE to_member = ? ORDER BY id`,
          input.memberId,
        )
        .map((r) => ({
          id: asNumber(r.id),
          data: toBase64Url(asBytes(r.data)),
          ts: asNumber(r.created_at),
        })),
    }
  }

  deleteMailbox(input: Who & { id: number }): void {
    this.requireMember(input)
    this.env.sql.exec(
      `DELETE FROM mailbox WHERE id = ? AND to_member = ?`,
      input.id,
      input.memberId,
    )
  }

  // ---------- Realtime ----------

  private broadcast(event: SpaceEvent): void {
    this.env.sockets.send(event)
  }

  /** Channels publish their events through the space's sockets. */
  relay(input: { event: SpaceEvent }): void {
    this.broadcast(input.event)
    if (input.event.type === 'message') {
      const author = input.event.message.memberId
      this.notify(input.event.channelId, (memberId) => memberId !== author)
    }
  }

  setCall(input: { channelId: string; participants: CallParticipant[] }): void {
    if (!this.channelKind(input.channelId)) return
    if (input.participants.length === 0) {
      this.env.sql.exec(`DELETE FROM calls WHERE channel_id = ?`, input.channelId)
    } else {
      this.env.sql.exec(
        `INSERT OR REPLACE INTO calls (channel_id, participants) VALUES (?, ?)`,
        input.channelId,
        JSON.stringify(input.participants),
      )
    }
    this.broadcast({
      v: 2,
      type: 'call',
      channelId: input.channelId,
      participants: input.participants,
    })
  }

  private async dropCallParticipants(mdids: string[]): Promise<void> {
    if (mdids.length === 0) return
    const set = new Set(mdids)
    for (const row of this.env.sql.exec(`SELECT channel_id, participants FROM calls`)) {
      const participants = JSON.parse(asString(row.participants)) as CallParticipant[]
      if (participants.some((p) => set.has(p.mdid))) {
        await this.env.directory.channel(asString(row.channel_id)).dropParticipants({ mdids })
      }
    }
  }

  /** Checks a socket's member token subject before the adapter attaches it. */
  canConnect(input: Who): boolean {
    try {
      this.requireMember(input)
      return true
    } catch {
      return false
    }
  }

  socketMessage(attachment: SocketAttachment, data: string): void {
    if (!this.wsLimits.take(attachment.connId, this.now())) {
      this.env.sockets.close((a) => a.connId === attachment.connId, 4008, 'rate limited')
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(data)
    } catch {
      return
    }
    const parsed = SpaceClientEvent.safeParse(raw)
    if (!parsed.success) return
    const event = parsed.data
    const { connId } = attachment
    switch (event.type) {
      case 'active':
        this.env.sockets.update(connId, { active: event.active })
        if (event.active) this.seen(attachment.subject)
        if (attachment.online) this.sharePresence(false)
        break
      case 'share':
        this.env.sockets.update(connId, { online: event.online, typing: event.typing })
        if (event.online || attachment.online) this.sharePresence(event.online)
        break
      case 'typing':
        // Only those who share it themselves see it. Which channel stays sealed.
        if (attachment.typing !== true) return
        this.env.sockets.send(
          { v: 2, type: 'typing', memberId: attachment.subject, data: event.data },
          (a) => a.typing === true && a.subject !== attachment.subject,
        )
        break
    }
  }

  socketClosed(attachment: SocketAttachment): void {
    if (attachment.online) this.sharePresence(false, attachment.connId)
  }

  /**
   * Tells those who share their status which members are online. Someone who does not share
   * theirs sees no one, and no one sees them.
   */
  private sharePresence(always: boolean, closed?: string): void {
    const active = new Map<string, boolean>()
    for (const a of this.env.sockets.list()) {
      if (a.connId === closed || a.online !== true) continue
      active.set(a.subject, active.get(a.subject) === true || a.active === true)
    }
    const members = [...active]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([memberId, isActive]) => ({ memberId, active: isActive }))
    const key = JSON.stringify(members)
    if (!always && key === this.presence) return
    this.presence = key
    this.env.sockets.send(
      { v: 2, type: 'presence', members },
      (a) => a.online === true && a.connId !== closed,
    )
  }

  // ---------- Notifications ----------

  /** Saves or removes this device's push address, which the API sealed for this space. */
  setPush(input: Who & { address: string | null }): void {
    this.requireMember(input)
    if (input.address === null) {
      this.dropPush(input.mdid)
    } else {
      this.env.sql.exec(
        `INSERT OR REPLACE INTO push (mdid, address, created_at) VALUES (?, ?, ?)`,
        input.mdid,
        input.address,
        this.now(),
      )
    }
  }

  private dropPush(mdid: string): void {
    this.env.sql.exec(`DELETE FROM push WHERE mdid = ?`, mdid)
    this.env.sql.exec(`DELETE FROM push_queue WHERE mdid = ?`, mdid)
  }

  /** Mutes a channel, or the whole space with an empty channel id, on all of the member's devices. */
  setMute(input: Who & { channelId: string; muted: boolean }): void {
    this.requireMember(input)
    if (input.channelId && !this.channelKind(input.channelId)) fail(ErrorCode.notFound)
    this.env.sql.exec(
      input.muted
        ? `INSERT OR IGNORE INTO mutes (member_id, channel_id) VALUES (?, ?)`
        : `DELETE FROM mutes WHERE member_id = ? AND channel_id = ?`,
      input.memberId,
      input.channelId,
    )
    this.env.sockets.send({ v: 2, type: 'space_changed' }, (a) => a.subject === input.memberId)
  }

  /** The member is using the app, so nothing is left to announce. */
  private seen(memberId: string): void {
    for (const row of this.env.sql.exec(`SELECT mdid FROM devices WHERE member_id = ?`, memberId)) {
      const mdid = asString(row.mdid)
      this.env.sql.exec(`DELETE FROM push_queue WHERE mdid = ?`, mdid)
      for (const key of this.pushedAt.keys()) {
        if (key.startsWith(`${mdid}:`)) this.pushedAt.delete(key)
      }
    }
  }

  /** Queues a push for every device of the chosen members who do not have the app open. */
  private notify(channelId: string, chosen: (memberId: string) => boolean): void {
    const now = this.now()
    for (const row of this.env.sql.exec(
      `SELECT p.mdid, d.member_id FROM push p JOIN devices d ON d.mdid = p.mdid WHERE NOT EXISTS (SELECT 1 FROM mutes m WHERE m.member_id = d.member_id AND m.channel_id IN ('', ?))`,
      channelId,
    )) {
      const mdid = asString(row.mdid)
      const memberId = asString(row.member_id)
      if (!chosen(memberId)) continue
      if (this.env.sockets.count((a) => a.subject === memberId && a.active === true) > 0) continue
      const key = `${mdid}:${channelId}`
      const last = this.pushedAt.get(key)
      if (last !== undefined && now - last < this.env.config.pushIntervalMs) continue
      this.pushedAt.set(key, now)
      this.env.sql.exec(
        `INSERT OR IGNORE INTO push_queue (mdid, channel_id) VALUES (?, ?)`,
        mdid,
        channelId,
      )
    }
    this.env.scheduler.background(this.sendQueuedPushes())
  }

  private async sendQueuedPushes(): Promise<void> {
    const batch = this.env.sql.exec(
      `SELECT q.mdid, q.channel_id, p.address, p.created_at FROM push_queue q JOIN push p ON p.mdid = q.mdid LIMIT ?`,
      PUSHES_PER_RUN,
    )
    if (batch.length === 0) return
    const spaceId = this.spaceId()
    const kind = this.kind()
    for (const r of batch) {
      this.env.sql.exec(
        `DELETE FROM push_queue WHERE mdid = ? AND channel_id = ?`,
        asString(r.mdid),
        asString(r.channel_id),
      )
    }
    if (this.env.sql.exec(`SELECT 1 FROM push_queue LIMIT 1`).length > 0) {
      this.env.scheduler.setAlarm(this.now())
    }
    await Promise.all(
      batch.map(async (r) => {
        const mdid = asString(r.mdid)
        const address = asString(r.address)
        const channelId = asString(r.channel_id)
        const payload: PushPayload =
          channelId === REQUEST
            ? { v: 2, type: 'request' }
            : { v: 2, type: 'message', kind, spaceId, channelId }
        const opened = await openPushAddress(
          this.env.config.sessionSigningKey,
          pushContext(spaceId, mdid),
          address,
        ).catch(() => null)
        // An address that cannot be opened was sealed before the server's key changed.
        const result = opened
          ? await this.env.push
              .send(opened, payload, { ttlSeconds: this.env.config.pushTtlSeconds })
              .catch(() => 'failed' as const)
          : 'gone'
        if (result !== 'gone') return
        // A new address may need a few seconds until the push service accepts it.
        const { pushSettleMs, pushRetryMs } = this.env.config
        if (opened && this.now() - Number(r.created_at) < pushSettleMs) {
          this.env.sql.exec(
            `INSERT OR IGNORE INTO push_queue (mdid, channel_id) SELECT mdid, ? FROM push WHERE mdid = ?`,
            channelId,
            mdid,
          )
          this.env.scheduler.setAlarm(this.now() + pushRetryMs)
        } else {
          // The device may have stored a new address in the meantime; that one stays.
          this.env.sql.exec(`DELETE FROM push WHERE mdid = ? AND address = ?`, mdid, address)
        }
      }),
    )
  }

  // ---------- Housekeeping ----------

  /** Old handshake messages and welcomes go; devices that were away longer simply rejoin. */
  async alarm(): Promise<void> {
    if (!this.meta('space_id')) return
    const now = this.now()
    this.env.scheduler.setAlarm(now + DAY)
    await this.sendQueuedPushes()
    const cutoff = now - this.env.config.handshakeRetentionMs
    this.env.sql.exec(`DELETE FROM welcomes WHERE created_at < ?`, cutoff)
    this.env.sql.exec(`DELETE FROM handshake WHERE created_at < ?`, cutoff)
    this.env.sql.exec(
      `DELETE FROM invites WHERE expires_at < ?`,
      now - this.env.config.inviteRetentionMs,
    )
    this.env.sql.exec(
      `DELETE FROM mailbox WHERE created_at < ?`,
      now - this.env.config.handshakeRetentionMs,
    )
  }
}
