import {
  type CallParticipant,
  type ChannelKind,
  type GuildSnapshot,
  type InvitePreview,
  type MemberInfo,
  type Role,
  type ServerEvent,
  ErrorCode,
  LIMITS,
} from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import type { SocketAttachment } from '../ports.ts'
import { TokenBuckets, asNumber, asString, migrate, one } from '../util.ts'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, role TEXT NOT NULL, display_name TEXT NOT NULL, device_ids TEXT NOT NULL, joined_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS invites (code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS calls (channel_id TEXT PRIMARY KEY, participants TEXT NOT NULL)`,
]

const CAN_MANAGE: Role[] = ['owner', 'admin']

export class GuildActor {
  private readonly wsLimits = new TokenBuckets(30, 5)

  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
    migrate(env.sql, SCHEMA)
  }

  private meta(key: string): string | undefined {
    return one(this.env.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, key))?.v
  }

  private guildId(): string {
    const id = this.meta('id')
    if (!id) fail(ErrorCode.notFound)
    return id
  }

  roleOf(input: { userId: string }): Role | null {
    const row = one(this.env.sql.exec(`SELECT role FROM members WHERE user_id = ?`, input.userId))
    return row ? (asString(row.role) as Role) : null
  }

  private requireRole(userId: string, allowed: Role[]): Role {
    this.guildId()
    const role = this.roleOf({ userId })
    if (!role) fail(ErrorCode.notFound)
    if (!allowed.includes(role)) fail(ErrorCode.forbidden)
    return role
  }

  private members(): MemberInfo[] {
    return this.env.sql
      .exec(`SELECT user_id, role, display_name, device_ids FROM members ORDER BY joined_at`)
      .map((r) => ({
        userId: asString(r.user_id),
        role: asString(r.role) as Role,
        displayName: asString(r.display_name),
        deviceIds: JSON.parse(asString(r.device_ids)) as string[],
      }))
  }

  private channelIds(): string[] {
    return this.env.sql.exec(`SELECT id FROM channels`).map((r) => asString(r.id))
  }

  private broadcast(event: ServerEvent): void {
    this.env.sockets.send(event)
  }

  /** Pushes the current membership to every channel and tells clients to re-sync. */
  private async membershipChanged(): Promise<void> {
    const members = this.members().map((m) => ({ userId: m.userId, deviceIds: m.deviceIds }))
    await Promise.all(
      this.channelIds().map((c) => this.env.directory.channel(c).setMembers({ members })),
    )
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  private async mirrorToUsers(userIds?: string[]): Promise<void> {
    const guildId = this.guildId()
    const name = this.meta('name') ?? ''
    const members = this.members().filter((m) => !userIds || userIds.includes(m.userId))
    await Promise.all(
      members.map((m) =>
        this.env.directory.user(m.userId).setGuild({ guildId, name, role: m.role }),
      ),
    )
  }

  // ---------- Lifecycle ----------

  async create(input: {
    guildId: string
    name: string
    owner: { userId: string; displayName: string; deviceIds: string[] }
    firstChannel: { id: string; name: string }
  }): Promise<void> {
    if (this.meta('id')) fail(ErrorCode.conflict)
    const now = this.env.clock.now()
    this.env.sql.transaction(() => {
      this.env.sql.exec(`INSERT INTO meta (k, v) VALUES ('id', ?)`, input.guildId)
      this.env.sql.exec(`INSERT INTO meta (k, v) VALUES ('name', ?)`, input.name)
      this.env.sql.exec(
        `INSERT INTO members (user_id, role, display_name, device_ids, joined_at) VALUES (?, 'owner', ?, ?, ?)`,
        input.owner.userId,
        input.owner.displayName,
        JSON.stringify(input.owner.deviceIds),
        now,
      )
      this.env.sql.exec(
        `INSERT INTO channels (id, name, kind, position) VALUES (?, ?, 'text', 0)`,
        input.firstChannel.id,
        input.firstChannel.name,
      )
    })
    await this.env.directory.channel(input.firstChannel.id).setup({
      channelId: input.firstChannel.id,
      kind: 'text',
      parent: { type: 'guild', id: input.guildId },
      members: [{ userId: input.owner.userId, deviceIds: input.owner.deviceIds }],
    })
    await this.mirrorToUsers()
  }

  snapshot(input: { userId: string }): GuildSnapshot {
    const myRole = this.requireRole(input.userId, ['owner', 'admin', 'member'])
    const calls: Record<string, CallParticipant[]> = {}
    for (const row of this.env.sql.exec(`SELECT channel_id, participants FROM calls`)) {
      calls[asString(row.channel_id)] = JSON.parse(asString(row.participants)) as CallParticipant[]
    }
    return {
      id: this.guildId(),
      name: this.meta('name') ?? '',
      myRole,
      channels: this.env.sql
        .exec(`SELECT id, name, kind, position FROM channels ORDER BY position, name`)
        .map((r) => ({
          id: asString(r.id),
          name: asString(r.name),
          kind: asString(r.kind) as ChannelKind,
          position: asNumber(r.position),
        })),
      members: this.members(),
      calls,
    }
  }

  async rename(input: { userId: string; name: string }): Promise<void> {
    this.requireRole(input.userId, CAN_MANAGE)
    this.env.sql.exec(`UPDATE meta SET v = ? WHERE k = 'name'`, input.name)
    await this.mirrorToUsers()
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  async destroy(input: { userId: string }): Promise<void> {
    this.requireRole(input.userId, ['owner'])
    await this.destroyAll()
  }

  private async destroyAll(): Promise<void> {
    const guildId = this.guildId()
    const members = this.members()
    const channels = this.channelIds()
    this.broadcast({ v: 1, type: 'guild_removed', guildId })
    this.env.sockets.close(() => true, 4004, 'guild removed')
    await Promise.all(channels.map((c) => this.env.directory.channel(c).destroy()))
    await Promise.all(
      members.map((m) => this.env.directory.user(m.userId).removeGuild({ guildId })),
    )
    await this.env.sql.deleteAll()
  }

  // ---------- Channels ----------

  isChannel(input: { channelId: string }): ChannelKind | null {
    const row = one(this.env.sql.exec(`SELECT kind FROM channels WHERE id = ?`, input.channelId))
    return row ? (asString(row.kind) as ChannelKind) : null
  }

  async createChannel(input: {
    userId: string
    channelId: string
    name: string
    kind: ChannelKind
  }): Promise<void> {
    this.requireRole(input.userId, CAN_MANAGE)
    const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM channels`))?.n)
    if (count >= LIMITS.channelsPerGuild) fail(ErrorCode.limitReached)
    const position =
      asNumber(one(this.env.sql.exec(`SELECT MAX(position) AS p FROM channels`))?.p) + 1
    this.env.sql.exec(
      `INSERT INTO channels (id, name, kind, position) VALUES (?, ?, ?, ?)`,
      input.channelId,
      input.name,
      input.kind,
      position,
    )
    await this.env.directory.channel(input.channelId).setup({
      channelId: input.channelId,
      kind: input.kind,
      parent: { type: 'guild', id: this.guildId() },
      members: this.members().map((m) => ({ userId: m.userId, deviceIds: m.deviceIds })),
    })
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  renameChannel(input: { userId: string; channelId: string; name: string }): void {
    this.requireRole(input.userId, CAN_MANAGE)
    if (!this.isChannel(input)) fail(ErrorCode.notFound)
    this.env.sql.exec(`UPDATE channels SET name = ? WHERE id = ?`, input.name, input.channelId)
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  async deleteChannel(input: { userId: string; channelId: string }): Promise<void> {
    this.requireRole(input.userId, CAN_MANAGE)
    if (!this.isChannel(input)) fail(ErrorCode.notFound)
    this.env.sql.exec(`DELETE FROM channels WHERE id = ?`, input.channelId)
    this.env.sql.exec(`DELETE FROM calls WHERE channel_id = ?`, input.channelId)
    await this.env.directory.channel(input.channelId).destroy()
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  // ---------- Invites ----------

  createInvite(input: { userId: string; codeHash: string; expiresAt: number }): void {
    this.requireRole(input.userId, CAN_MANAGE)
    this.env.sql.exec(`DELETE FROM invites WHERE expires_at < ?`, this.env.clock.now())
    this.env.sql.exec(
      `INSERT INTO invites (code_hash, expires_at) VALUES (?, ?)`,
      input.codeHash,
      input.expiresAt,
    )
  }

  private validInvite(codeHash: string): number {
    const row = one(
      this.env.sql.exec(`SELECT expires_at FROM invites WHERE code_hash = ?`, codeHash),
    )
    if (!row) fail(ErrorCode.notFound)
    const expiresAt = asNumber(row.expires_at)
    if (expiresAt < this.env.clock.now()) {
      this.env.sql.exec(`DELETE FROM invites WHERE code_hash = ?`, codeHash)
      fail(ErrorCode.expired)
    }
    return expiresAt
  }

  previewInvite(input: { codeHash: string }): InvitePreview {
    const guildId = this.guildId()
    const expiresAt = this.validInvite(input.codeHash)
    return {
      guildId,
      guildName: this.meta('name') ?? '',
      memberCount: asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM members`))?.n),
      expiresAt,
    }
  }

  async acceptInvite(input: {
    codeHash: string
    userId: string
    displayName: string
    deviceIds: string[]
  }): Promise<void> {
    this.guildId()
    this.validInvite(input.codeHash)
    if (this.roleOf({ userId: input.userId })) return
    const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM members`))?.n)
    if (count >= LIMITS.membersPerGuild) fail(ErrorCode.limitReached)
    this.env.sql.exec(
      `INSERT INTO members (user_id, role, display_name, device_ids, joined_at) VALUES (?, 'member', ?, ?, ?)`,
      input.userId,
      input.displayName,
      JSON.stringify(input.deviceIds),
      this.env.clock.now(),
    )
    await this.mirrorToUsers([input.userId])
    await this.membershipChanged()
  }

  // ---------- Members ----------

  async setRole(input: {
    userId: string
    targetId: string
    role: 'admin' | 'member'
  }): Promise<void> {
    this.requireRole(input.userId, ['owner'])
    const target = this.roleOf({ userId: input.targetId })
    if (!target) fail(ErrorCode.notFound)
    if (target === 'owner') fail(ErrorCode.forbidden)
    this.env.sql.exec(`UPDATE members SET role = ? WHERE user_id = ?`, input.role, input.targetId)
    await this.mirrorToUsers([input.targetId])
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  async kick(input: { userId: string; targetId: string }): Promise<void> {
    const actor = this.requireRole(input.userId, CAN_MANAGE)
    const target = this.roleOf({ userId: input.targetId })
    if (!target) fail(ErrorCode.notFound)
    if (target === 'owner' || input.targetId === input.userId) fail(ErrorCode.forbidden)
    if (actor === 'admin' && target !== 'member') fail(ErrorCode.forbidden)
    await this.removeMember(input.targetId)
  }

  async leave(input: { userId: string; deletingAccount?: boolean }): Promise<void> {
    const role = this.roleOf({ userId: input.userId })
    if (!role) {
      if (input.deletingAccount) return
      fail(ErrorCode.notFound)
    }
    if (role === 'owner') {
      const successor = this.env.sql.exec(
        `SELECT user_id FROM members WHERE user_id != ? ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at LIMIT 1`,
        input.userId,
      )[0]
      if (!successor) {
        await this.destroyAll()
        return
      }
      this.env.sql.exec(
        `UPDATE members SET role = 'owner' WHERE user_id = ?`,
        asString(successor.user_id),
      )
      await this.mirrorToUsers([asString(successor.user_id)])
    }
    await this.removeMember(input.userId)
  }

  private async removeMember(userId: string): Promise<void> {
    const guildId = this.guildId()
    this.env.sql.exec(`DELETE FROM members WHERE user_id = ?`, userId)
    this.env.sockets.send({ v: 1, type: 'guild_removed', guildId }, (a) => a.userId === userId)
    this.env.sockets.close((a) => a.userId === userId, 4003, 'removed')
    await this.env.directory.user(userId).removeGuild({ guildId })
    await this.membershipChanged()
  }

  async updateMemberDevices(input: { userId: string; deviceIds: string[] }): Promise<void> {
    if (!this.roleOf(input)) return
    this.env.sql.exec(
      `UPDATE members SET device_ids = ? WHERE user_id = ?`,
      JSON.stringify(input.deviceIds),
      input.userId,
    )
    await this.membershipChanged()
  }

  updateMemberName(input: { userId: string; displayName: string }): void {
    if (!this.roleOf(input)) return
    this.env.sql.exec(
      `UPDATE members SET display_name = ? WHERE user_id = ?`,
      input.displayName,
      input.userId,
    )
    this.broadcast({ v: 1, type: 'guild_changed', guildId: this.guildId() })
  }

  // ---------- Realtime relay ----------

  relay(input: { event: ServerEvent }): void {
    this.broadcast(input.event)
  }

  setCall(input: { channelId: string; participants: CallParticipant[] }): void {
    if (!this.isChannel(input)) return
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
      v: 1,
      type: 'call',
      channelId: input.channelId,
      participants: input.participants,
    })
  }

  socketMessage(attachment: SocketAttachment, _data: string): void {
    if (!this.wsLimits.take(attachment.connId, this.env.clock.now())) {
      this.env.sockets.close((a) => a.connId === attachment.connId, 4008, 'rate limited')
    }
  }
}
