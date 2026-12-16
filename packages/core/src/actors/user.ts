import {
  type CiphersuiteName,
  type DeviceInfo,
  type MeResponse,
  type Role,
  type ServerEvent,
  type WelcomeItem,
  ErrorCode,
  LIMITS,
  fromBase64Url,
  randomId,
  toBase64Url,
} from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import type { PasskeyCredential, SocketAttachment } from '../ports.ts'
import { TokenBuckets, asBytes, asNumber, asString, dayOf, migrate, one } from '../util.ts'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_day INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS used_challenges (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS key_packages (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, suite TEXT NOT NULL, data BLOB NOT NULL, last_resort INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS key_packages_device ON key_packages (device_id, suite, last_resort)`,
  `CREATE TABLE IF NOT EXISTS welcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, channel_id TEXT NOT NULL, generation INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS guilds (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS dms (channel_id TEXT PRIMARY KEY, peer_id TEXT NOT NULL, peer_name TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
]

export interface NewCredential {
  credential: PasskeyCredential
  deviceId: string
  deviceLabel: string
  sessionId: string
  sessionExpiresAt: number
  challengeHash: string
}

export class UserActor {
  private readonly limits = new TokenBuckets(120, 20)

  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
    migrate(env.sql, SCHEMA)
  }

  private meta(key: string): string | undefined {
    const row = one(this.env.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, key))
    return row?.v
  }

  private requireAccount(): string {
    const userId = this.meta('user_id')
    if (!userId) fail(ErrorCode.notFound)
    return userId
  }

  private useChallenge(hash: string, expiresAt: number): void {
    const now = this.env.clock.now()
    this.env.sql.exec(`DELETE FROM used_challenges WHERE expires_at < ?`, now)
    if (one(this.env.sql.exec(`SELECT 1 FROM used_challenges WHERE hash = ?`, hash))) {
      fail(ErrorCode.unauthorized)
    }
    this.env.sql.exec(
      `INSERT INTO used_challenges (hash, expires_at) VALUES (?, ?)`,
      hash,
      expiresAt,
    )
  }

  private insertDevice(input: NewCredential): void {
    const now = this.env.clock.now()
    const c = input.credential
    if (one(this.env.sql.exec(`SELECT 1 FROM credentials WHERE id = ?`, c.id)))
      fail(ErrorCode.conflict)
    this.env.sql.exec(
      `INSERT INTO devices (id, label, created_at, last_seen_day) VALUES (?, ?, ?, ?)`,
      input.deviceId,
      input.deviceLabel,
      now,
      dayOf(now),
    )
    this.env.sql.exec(
      `INSERT INTO credentials (id, device_id, public_key, counter, transports) VALUES (?, ?, ?, ?, ?)`,
      c.id,
      input.deviceId,
      c.publicKey,
      c.counter,
      JSON.stringify(c.transports),
    )
    this.env.sql.exec(
      `INSERT INTO sessions (id, device_id, expires_at) VALUES (?, ?, ?)`,
      input.sessionId,
      input.deviceId,
      input.sessionExpiresAt,
    )
  }

  // ---------- Account creation and sign-in ----------

  createAccount(input: NewCredential & { userId: string; displayName: string }): void {
    this.env.sql.transaction(() => {
      if (this.meta('user_id')) fail(ErrorCode.conflict)
      this.useChallenge(input.challengeHash, this.env.clock.now() + this.env.config.challengeTtlMs)
      this.env.sql.exec(`INSERT INTO meta (k, v) VALUES ('user_id', ?)`, input.userId)
      this.env.sql.exec(`INSERT INTO meta (k, v) VALUES ('display_name', ?)`, input.displayName)
      this.insertDevice(input)
    })
  }

  createLink(input: { secretHash: string }): { linkId: string; expiresAt: number } {
    this.requireAccount()
    const now = this.env.clock.now()
    this.env.sql.exec(`DELETE FROM links WHERE expires_at < ?`, now)
    const linkId = randomId()
    const expiresAt = now + this.env.config.linkTtlMs
    this.env.sql.exec(
      `INSERT INTO links (id, secret_hash, expires_at) VALUES (?, ?, ?)`,
      linkId,
      input.secretHash,
      expiresAt,
    )
    return { linkId, expiresAt }
  }

  checkLink(input: { linkId: string; secretHash: string }): {
    userId: string
    displayName: string
  } {
    const userId = this.requireAccount()
    const row = one(
      this.env.sql.exec<{ secret_hash: string; expires_at: number }>(
        `SELECT secret_hash, expires_at FROM links WHERE id = ?`,
        input.linkId,
      ),
    )
    if (!row || row.secret_hash !== input.secretHash) fail(ErrorCode.notFound)
    if (asNumber(row.expires_at) < this.env.clock.now()) fail(ErrorCode.expired)
    const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM devices`))?.n)
    if (count >= LIMITS.devicesPerUser) fail(ErrorCode.limitReached)
    return { userId, displayName: this.meta('display_name') ?? '' }
  }

  async addLinkedDevice(
    input: NewCredential & { linkId: string; secretHash: string },
  ): Promise<void> {
    this.env.sql.transaction(() => {
      this.checkLink(input)
      this.useChallenge(input.challengeHash, this.env.clock.now() + this.env.config.challengeTtlMs)
      this.env.sql.exec(`DELETE FROM links WHERE id = ?`, input.linkId)
      this.insertDevice(input)
    })
    await this.propagateDevices()
  }

  getCredential(input: {
    credentialId: string
  }): (PasskeyCredential & { deviceId: string }) | null {
    const row = one(
      this.env.sql.exec(
        `SELECT id, device_id, public_key, counter, transports FROM credentials WHERE id = ?`,
        input.credentialId,
      ),
    )
    if (!row) return null
    return {
      id: asString(row.id),
      deviceId: asString(row.device_id),
      publicKey: asBytes(row.public_key),
      counter: asNumber(row.counter),
      transports: JSON.parse(asString(row.transports)) as string[],
    }
  }

  completeLogin(input: {
    credentialId: string
    newCounter: number
    challengeHash: string
    sessionId: string
    expiresAt: number
    deviceId?: string | undefined
    newDeviceId: string
    deviceLabel: string
  }): { deviceId: string; newDevice: boolean } {
    const result = this.env.sql.transaction(() => {
      this.requireAccount()
      const cred = this.getCredential({ credentialId: input.credentialId })
      if (!cred) fail(ErrorCode.unauthorized)
      const now = this.env.clock.now()
      this.useChallenge(input.challengeHash, now + this.env.config.challengeTtlMs)
      this.env.sql.exec(
        `UPDATE credentials SET counter = ? WHERE id = ?`,
        input.newCounter,
        cred.id,
      )
      this.env.sql.exec(`DELETE FROM sessions WHERE expires_at < ?`, now)
      let deviceId = input.deviceId
      let newDevice = false
      if (!deviceId || !one(this.env.sql.exec(`SELECT 1 FROM devices WHERE id = ?`, deviceId))) {
        const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM devices`))?.n)
        if (count >= LIMITS.devicesPerUser) fail(ErrorCode.limitReached)
        deviceId = input.newDeviceId
        newDevice = true
        this.env.sql.exec(
          `INSERT INTO devices (id, label, created_at, last_seen_day) VALUES (?, ?, ?, ?)`,
          deviceId,
          input.deviceLabel,
          now,
          dayOf(now),
        )
      }
      this.env.sql.exec(
        `INSERT INTO sessions (id, device_id, expires_at) VALUES (?, ?, ?)`,
        input.sessionId,
        deviceId,
        input.expiresAt,
      )
      return { deviceId, newDevice }
    })
    return result
  }

  /** Tells guilds and DMs about a device that signed in for the first time. */
  async announceDevices(): Promise<void> {
    await this.propagateDevices()
  }

  /** Called for every authenticated request: checks the session and the per-user rate limit. */
  authorize(input: { sessionId: string; deviceId: string; cost?: number }): {
    displayName: string
  } {
    const now = this.env.clock.now()
    const row = one(
      this.env.sql.exec<{ device_id: string; expires_at: number }>(
        `SELECT device_id, expires_at FROM sessions WHERE id = ?`,
        input.sessionId,
      ),
    )
    if (!row || row.device_id !== input.deviceId || asNumber(row.expires_at) < now) {
      fail(ErrorCode.unauthorized)
    }
    if (!this.limits.take('user', now, input.cost ?? 1)) fail(ErrorCode.rateLimited)
    this.env.sql.exec(
      `UPDATE devices SET last_seen_day = ? WHERE id = ? AND last_seen_day < ?`,
      dayOf(now),
      input.deviceId,
      dayOf(now),
    )
    return { displayName: this.meta('display_name') ?? '' }
  }

  logout(input: { sessionId: string }): void {
    this.env.sql.exec(`DELETE FROM sessions WHERE id = ?`, input.sessionId)
  }

  // ---------- Profile and devices ----------

  me(input: { deviceId: string }): MeResponse {
    const userId = this.requireAccount()
    const devices: DeviceInfo[] = this.env.sql
      .exec(`SELECT id, label, created_at, last_seen_day FROM devices ORDER BY created_at`)
      .map((r) => ({
        id: asString(r.id),
        label: asString(r.label),
        createdAt: asNumber(r.created_at),
        lastSeenDay: asNumber(r.last_seen_day),
      }))
    return {
      userId,
      deviceId: input.deviceId,
      displayName: this.meta('display_name') ?? '',
      devices,
      guilds: this.env.sql.exec(`SELECT id, name, role FROM guilds ORDER BY name`).map((r) => ({
        id: asString(r.id),
        name: asString(r.name),
        role: asString(r.role) as Role,
      })),
      dms: this.env.sql
        .exec(`SELECT channel_id, peer_id, peer_name FROM dms ORDER BY peer_name`)
        .map((r) => ({
          channelId: asString(r.channel_id),
          peerId: asString(r.peer_id),
          peerName: asString(r.peer_name),
        })),
    }
  }

  publicProfile(): { userId: string; displayName: string; deviceIds: string[] } {
    const userId = this.requireAccount()
    return {
      userId,
      displayName: this.meta('display_name') ?? '',
      deviceIds: this.deviceIds(),
    }
  }

  private deviceIds(): string[] {
    return this.env.sql.exec(`SELECT id FROM devices ORDER BY id`).map((r) => asString(r.id))
  }

  async updateProfile(input: { displayName: string }): Promise<void> {
    const userId = this.requireAccount()
    this.env.sql.exec(`UPDATE meta SET v = ? WHERE k = 'display_name'`, input.displayName)
    const guilds = this.env.sql.exec(`SELECT id FROM guilds`).map((r) => asString(r.id))
    const dms = this.env.sql.exec(`SELECT channel_id, peer_id FROM dms`)
    await Promise.all([
      ...guilds.map((g) =>
        this.env.directory.guild(g).updateMemberName({ userId, displayName: input.displayName }),
      ),
      ...dms.map((d) =>
        this.env.directory
          .user(asString(d.peer_id))
          .setDmPeerName({ channelId: asString(d.channel_id), peerName: input.displayName }),
      ),
    ])
    this.deliver({ event: { v: 1, type: 'account_changed' } })
  }

  async removeDevice(input: { deviceId: string }): Promise<void> {
    this.requireAccount()
    const exists = one(this.env.sql.exec(`SELECT 1 FROM devices WHERE id = ?`, input.deviceId))
    if (!exists) fail(ErrorCode.notFound)
    this.env.sql.transaction(() => {
      this.env.sql.exec(`DELETE FROM devices WHERE id = ?`, input.deviceId)
      const remaining = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM devices`))?.n)
      if (remaining > 0)
        this.env.sql.exec(`DELETE FROM credentials WHERE device_id = ?`, input.deviceId)
      this.env.sql.exec(`DELETE FROM sessions WHERE device_id = ?`, input.deviceId)
      this.env.sql.exec(`DELETE FROM key_packages WHERE device_id = ?`, input.deviceId)
      this.env.sql.exec(`DELETE FROM welcomes WHERE device_id = ?`, input.deviceId)
    })
    this.env.sockets.send({ v: 1, type: 'session_revoked' }, (a) => a.deviceId === input.deviceId)
    this.env.sockets.close((a) => a.deviceId === input.deviceId, 4001, 'revoked')
    await this.propagateDevices()
  }

  private async propagateDevices(): Promise<void> {
    const userId = this.requireAccount()
    const deviceIds = this.deviceIds()
    const guilds = this.env.sql.exec(`SELECT id FROM guilds`).map((r) => asString(r.id))
    const dms = this.env.sql.exec(`SELECT channel_id FROM dms`).map((r) => asString(r.channel_id))
    await Promise.all([
      ...guilds.map((g) => this.env.directory.guild(g).updateMemberDevices({ userId, deviceIds })),
      ...dms.map((c) => this.env.directory.channel(c).setMemberDevices({ userId, deviceIds })),
    ])
    this.deliver({ event: { v: 1, type: 'account_changed' } })
  }

  /** Deletes everything this account has on the server. */
  async deleteAccount(): Promise<void> {
    const userId = this.requireAccount()
    const guilds = this.env.sql.exec(`SELECT id FROM guilds`).map((r) => asString(r.id))
    const dms = this.env.sql.exec(`SELECT channel_id, peer_id FROM dms`)
    this.env.sql.exec(`DELETE FROM sessions`)
    this.env.sockets.send({ v: 1, type: 'session_revoked' })
    this.env.sockets.close(() => true, 4001, 'deleted')
    for (const g of guilds) {
      await this.env.directory.guild(g).leave({ userId, deletingAccount: true })
    }
    for (const d of dms) {
      const channelId = asString(d.channel_id)
      await this.env.directory.channel(channelId).destroy()
      await this.env.directory.user(asString(d.peer_id)).removeDm({ channelId })
    }
    await this.env.sql.deleteAll()
  }

  // ---------- Key packages ----------

  uploadKeyPackages(input: {
    deviceId: string
    items: { ciphersuite: CiphersuiteName; data: string; lastResort: boolean }[]
  }): { counts: Record<string, number> } {
    this.env.sql.transaction(() => {
      const total = asNumber(
        one(
          this.env.sql.exec(
            `SELECT COUNT(*) AS n FROM key_packages WHERE device_id = ?`,
            input.deviceId,
          ),
        )?.n,
      )
      if (total + input.items.length > LIMITS.keyPackagesPerDevice) fail(ErrorCode.limitReached)
      for (const item of input.items) {
        if (item.lastResort) {
          this.env.sql.exec(
            `DELETE FROM key_packages WHERE device_id = ? AND suite = ? AND last_resort = 1`,
            input.deviceId,
            item.ciphersuite,
          )
        }
        this.env.sql.exec(
          `INSERT INTO key_packages (device_id, suite, data, last_resort) VALUES (?, ?, ?, ?)`,
          input.deviceId,
          item.ciphersuite,
          fromBase64Url(item.data),
          item.lastResort ? 1 : 0,
        )
      }
    })
    return this.keyPackageCounts({ deviceId: input.deviceId })
  }

  keyPackageCounts(input: { deviceId: string }): { counts: Record<string, number> } {
    const counts: Record<string, number> = {}
    for (const row of this.env.sql.exec(
      `SELECT suite, COUNT(*) AS n FROM key_packages WHERE device_id = ? AND last_resort = 0 GROUP BY suite`,
      input.deviceId,
    )) {
      counts[asString(row.suite)] = asNumber(row.n)
    }
    return { counts }
  }

  /** Hands out one key package. One-time packages are deleted, the last-resort one is kept. */
  claimKeyPackage(input: { deviceId: string; suite: CiphersuiteName }): string | null {
    return this.env.sql.transaction(() => {
      const row = one(
        this.env.sql.exec(
          `SELECT id, data, last_resort FROM key_packages WHERE device_id = ? AND suite = ? ORDER BY last_resort ASC, id ASC LIMIT 1`,
          input.deviceId,
          input.suite,
        ),
      )
      if (!row) return null
      if (asNumber(row.last_resort) === 0) {
        this.env.sql.exec(`DELETE FROM key_packages WHERE id = ?`, asNumber(row.id))
      }
      return toBase64Url(asBytes(row.data))
    })
  }

  // ---------- Welcomes ----------

  storeWelcome(input: {
    deviceId: string
    channelId: string
    generation: number
    data: string
  }): void {
    if (!one(this.env.sql.exec(`SELECT 1 FROM devices WHERE id = ?`, input.deviceId))) return
    const now = this.env.clock.now()
    this.env.sql.exec(
      `DELETE FROM welcomes WHERE created_at < ?`,
      now - this.env.config.welcomeRetentionMs,
    )
    this.env.sql.exec(
      `INSERT INTO welcomes (device_id, channel_id, generation, data, created_at) VALUES (?, ?, ?, ?, ?)`,
      input.deviceId,
      input.channelId,
      input.generation,
      fromBase64Url(input.data),
      now,
    )
    this.deliver({
      event: { v: 1, type: 'welcome', channelId: input.channelId },
      deviceId: input.deviceId,
    })
  }

  listWelcomes(input: { deviceId: string }): WelcomeItem[] {
    return this.env.sql
      .exec(
        `SELECT id, channel_id, generation, data FROM welcomes WHERE device_id = ? ORDER BY id`,
        input.deviceId,
      )
      .map((r) => ({
        id: asNumber(r.id),
        channelId: asString(r.channel_id),
        generation: asNumber(r.generation),
        data: toBase64Url(asBytes(r.data)),
      }))
  }

  deleteWelcome(input: { deviceId: string; id: number }): void {
    this.env.sql.exec(
      `DELETE FROM welcomes WHERE id = ? AND device_id = ?`,
      input.id,
      input.deviceId,
    )
  }

  // ---------- Membership mirror ----------

  guildCount(): number {
    return asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM guilds`))?.n)
  }

  setGuild(input: { guildId: string; name: string; role: Role }): void {
    this.env.sql.exec(
      `INSERT INTO guilds (id, name, role) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role`,
      input.guildId,
      input.name,
      input.role,
    )
    this.deliver({ event: { v: 1, type: 'guild_changed', guildId: input.guildId } })
  }

  removeGuild(input: { guildId: string }): void {
    this.env.sql.exec(`DELETE FROM guilds WHERE id = ?`, input.guildId)
    this.deliver({ event: { v: 1, type: 'guild_removed', guildId: input.guildId } })
  }

  guildIds(): string[] {
    return this.env.sql.exec(`SELECT id FROM guilds`).map((r) => asString(r.id))
  }

  findDm(input: { peerId: string }): string | null {
    const row = one(this.env.sql.exec(`SELECT channel_id FROM dms WHERE peer_id = ?`, input.peerId))
    return row ? asString(row.channel_id) : null
  }

  addDm(input: { channelId: string; peerId: string; peerName: string }): void {
    this.requireAccount()
    this.env.sql.exec(
      `INSERT OR REPLACE INTO dms (channel_id, peer_id, peer_name) VALUES (?, ?, ?)`,
      input.channelId,
      input.peerId,
      input.peerName,
    )
    this.deliver({ event: { v: 1, type: 'account_changed' } })
  }

  setDmPeerName(input: { channelId: string; peerName: string }): void {
    this.env.sql.exec(
      `UPDATE dms SET peer_name = ? WHERE channel_id = ?`,
      input.peerName,
      input.channelId,
    )
    this.deliver({ event: { v: 1, type: 'account_changed' } })
  }

  removeDm(input: { channelId: string }): void {
    this.env.sql.exec(`DELETE FROM dms WHERE channel_id = ?`, input.channelId)
    this.deliver({ event: { v: 1, type: 'account_changed' } })
  }

  hasDm(input: { channelId: string }): boolean {
    return !!one(this.env.sql.exec(`SELECT 1 FROM dms WHERE channel_id = ?`, input.channelId))
  }

  sharesGuild(input: { guildIds: string[] }): boolean {
    const mine = new Set(this.guildIds())
    return input.guildIds.some((g) => mine.has(g))
  }

  // ---------- Realtime ----------

  deliver(input: { event: ServerEvent; deviceId?: string }): void {
    const filter = input.deviceId
      ? (a: SocketAttachment) => a.deviceId === input.deviceId
      : undefined
    this.env.sockets.send(input.event, filter)
  }

  socketMessage(attachment: SocketAttachment, _data: string): void {
    if (!this.limits.take(`ws:${attachment.connId}`, this.env.clock.now())) {
      this.env.sockets.close((a) => a.connId === attachment.connId, 4008, 'rate limited')
    }
  }
}
