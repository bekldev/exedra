import {
  type CallJoinResponse,
  type CallParticipant,
  type ChannelKind,
  type ChannelState,
  type CiphersuiteName,
  type MessagesPage,
  type PullResponse,
  type ServerEvent,
  type StoredMessage,
  type SyncResponse,
  type TrackKind,
  DEFAULT_CIPHERSUITE,
  ErrorCode,
  LIMITS,
  fromBase64Url,
  toBase64Url,
} from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import { asBytes, asNumber, asString, migrate, one } from '../util.ts'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, device_ids TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mls_devices (device_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, joined_seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rejoin (device_id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, generation INTEGER NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, sender_user TEXT NOT NULL, sender_device TEXT NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cursors (device_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS missing_kp (device_id TEXT PRIMARY KEY, until INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS participants (device_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id TEXT NOT NULL, muted INTEGER NOT NULL, camera INTEGER NOT NULL, screen INTEGER NOT NULL, tracks TEXT NOT NULL, pulled TEXT NOT NULL, last_heartbeat INTEGER NOT NULL, last_accounted INTEGER NOT NULL)`,
]

const MAX_ADDS_PER_COMMIT = 50
const MISSING_KEY_PACKAGE_GRACE_MS = 60_000
const DAY = 86_400_000

type ChannelType = ChannelKind | 'dm'
type Parent = { type: 'guild' | 'dm'; id: string }

interface PushedTrack {
  kind: TrackKind
  mid: string
  trackName: string
}
interface PulledTrackRow {
  mid: string
  deviceId: string
  kind: TrackKind
}

export class ChannelActor {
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

  private channelId(): string {
    const id = this.meta('channel_id')
    if (!id) fail(ErrorCode.notFound)
    return id
  }

  private kind(): ChannelType {
    return (this.meta('kind') ?? 'text') as ChannelType
  }

  private parent(): Parent {
    return {
      type: (this.meta('parent_type') ?? 'guild') as Parent['type'],
      id: this.meta('parent_id') ?? '',
    }
  }

  private suite(): CiphersuiteName {
    return (this.meta('suite') ?? DEFAULT_CIPHERSUITE) as CiphersuiteName
  }

  // ---------- Membership ----------

  async setup(input: {
    channelId: string
    kind: ChannelType
    parent: Parent
    members: { userId: string; deviceIds: string[] }[]
  }): Promise<void> {
    if (!this.meta('channel_id')) {
      this.env.sql.transaction(() => {
        this.setMeta('channel_id', input.channelId)
        this.setMeta('kind', input.kind)
        this.setMeta('parent_type', input.parent.type)
        this.setMeta('parent_id', input.parent.id)
        this.setMeta('generation', 0)
        this.setMeta('suite', DEFAULT_CIPHERSUITE)
        this.setMeta('initialized', 0)
        this.setMeta('epoch', 0)
        this.setMeta('last_seq', 0)
        this.setMeta('pruned_before', 0)
      })
      this.env.scheduler.setAlarm(this.env.clock.now() + DAY)
    }
    await this.setMembers({ members: input.members })
  }

  async setMembers(input: { members: { userId: string; deviceIds: string[] }[] }): Promise<void> {
    this.channelId()
    this.env.sql.transaction(() => {
      this.env.sql.exec(`DELETE FROM members`)
      for (const m of input.members) {
        this.env.sql.exec(
          `INSERT INTO members (user_id, device_ids) VALUES (?, ?)`,
          m.userId,
          JSON.stringify(m.deviceIds),
        )
      }
    })
    await this.afterMembershipChange()
  }

  async setMemberDevices(input: { userId: string; deviceIds: string[] }): Promise<void> {
    this.channelId()
    this.env.sql.exec(
      `UPDATE members SET device_ids = ? WHERE user_id = ?`,
      JSON.stringify(input.deviceIds),
      input.userId,
    )
    await this.afterMembershipChange()
  }

  private async afterMembershipChange(): Promise<void> {
    const expected = this.expectedDevices()
    const gone = this.env.sql
      .exec(`SELECT device_id FROM participants`)
      .map((r) => asString(r.device_id))
      .filter((d) => !expected.has(d))
    for (const d of gone) this.env.sql.exec(`DELETE FROM participants WHERE device_id = ?`, d)
    if (gone.length > 0) await this.emitCall()
    this.resetIfOrphaned()
    if (this.parent().type === 'dm') {
      await this.emit({
        v: 1,
        type: 'channel',
        channelId: this.channelId(),
        event: { kind: 'sync', reason: 'members' },
      })
    }
  }

  private expectedDevices(): Map<string, string> {
    const map = new Map<string, string>()
    for (const row of this.env.sql.exec(`SELECT user_id, device_ids FROM members`)) {
      for (const d of JSON.parse(asString(row.device_ids)) as string[])
        map.set(d, asString(row.user_id))
    }
    return map
  }

  private mlsDevices(): Map<string, { userId: string; joinedSeq: number }> {
    const map = new Map<string, { userId: string; joinedSeq: number }>()
    for (const row of this.env.sql.exec(`SELECT device_id, user_id, joined_seq FROM mls_devices`)) {
      map.set(asString(row.device_id), {
        userId: asString(row.user_id),
        joinedSeq: asNumber(row.joined_seq),
      })
    }
    return map
  }

  private pendingRemoves(): string[] {
    const expected = this.expectedDevices()
    const rejoin = new Set(
      this.env.sql.exec(`SELECT device_id FROM rejoin`).map((r) => asString(r.device_id)),
    )
    return [...this.mlsDevices().keys()].filter((d) => !expected.has(d) || rejoin.has(d))
  }

  private pendingAdds(): string[] {
    const current = this.mlsDevices()
    return [...this.expectedDevices().keys()].filter((d) => !current.has(d))
  }

  /**
   * Devices that should be in the group and can be added right now. Devices without a key
   * package are skipped for a short while so they cannot block the channel.
   */
  private blockingAdds(): string[] {
    const now = this.env.clock.now()
    const skipped = new Set(
      this.env.sql
        .exec(`SELECT device_id FROM missing_kp WHERE until > ?`, now)
        .map((r) => asString(r.device_id)),
    )
    return this.pendingAdds().filter((d) => !skipped.has(d))
  }

  /** Checks that the caller is a member and the device belongs to them. */
  private access(userId: string, deviceId: string): void {
    this.channelId()
    const row = one(this.env.sql.exec(`SELECT device_ids FROM members WHERE user_id = ?`, userId))
    if (!row) fail(ErrorCode.forbidden)
    const devices = JSON.parse(asString(row.device_ids)) as string[]
    if (!devices.includes(deviceId)) fail(ErrorCode.forbidden)
  }

  private requireInGroup(deviceId: string): { joinedSeq: number } {
    const row = one(
      this.env.sql.exec(`SELECT joined_seq FROM mls_devices WHERE device_id = ?`, deviceId),
    )
    if (!row) fail(ErrorCode.syncRequired)
    return { joinedSeq: asNumber(row.joined_seq) }
  }

  /** A group nobody can extend any more starts over with a new generation. */
  private resetIfOrphaned(): void {
    if (this.num('initialized') !== 1) return
    const current = this.mlsDevices()
    const expected = this.expectedDevices()
    const rejoin = new Set(
      this.env.sql.exec(`SELECT device_id FROM rejoin`).map((r) => asString(r.device_id)),
    )
    const usable = [...current.keys()].filter((d) => expected.has(d) && !rejoin.has(d))
    if (usable.length === 0) this.startGeneration(this.suite())
  }

  private startGeneration(suite: CiphersuiteName): number {
    const generation = this.num('generation') + 1
    this.env.sql.transaction(() => {
      this.setMeta('generation', generation)
      this.setMeta('suite', suite)
      this.setMeta('initialized', 0)
      this.setMeta('epoch', 0)
      this.env.sql.exec(`DELETE FROM mls_devices`)
      this.env.sql.exec(`DELETE FROM rejoin`)
      this.env.sql.exec(`DELETE FROM cursors`)
      this.env.sql.exec(`DELETE FROM missing_kp`)
    })
    return generation
  }

  // ---------- Group state ----------

  state(input: { userId: string; deviceId: string }): ChannelState {
    this.access(input.userId, input.deviceId)
    this.resetIfOrphaned()
    const mine = one(
      this.env.sql.exec(`SELECT joined_seq FROM mls_devices WHERE device_id = ?`, input.deviceId),
    )
    return {
      channelId: this.channelId(),
      kind: this.kind(),
      generation: this.num('generation'),
      ciphersuite: this.suite(),
      initialized: this.num('initialized') === 1,
      epoch: this.num('epoch'),
      lastSeq: this.num('last_seq'),
      inGroup: !!mine,
      joinedSeq: mine ? asNumber(mine.joined_seq) : null,
      pendingAdds: this.pendingAdds().length,
      pendingRemoves: this.pendingRemoves().length,
    }
  }

  initGroup(input: {
    userId: string
    deviceId: string
    generation: number
    ciphersuite: CiphersuiteName
  }): ChannelState {
    this.access(input.userId, input.deviceId)
    this.env.sql.transaction(() => {
      if (input.generation !== this.num('generation')) fail(ErrorCode.staleEpoch)
      if (this.num('initialized') === 1) fail(ErrorCode.conflict)
      if (input.ciphersuite !== this.suite()) fail(ErrorCode.badRequest)
      this.setMeta('initialized', 1)
      this.setMeta('epoch', 0)
      this.env.sql.exec(
        `INSERT INTO mls_devices (device_id, user_id, joined_seq) VALUES (?, ?, ?)`,
        input.deviceId,
        input.userId,
        this.num('last_seq'),
      )
    })
    return this.state(input)
  }

  async sync(input: { userId: string; deviceId: string }): Promise<SyncResponse> {
    this.access(input.userId, input.deviceId)
    this.requireInGroup(input.deviceId)
    const expected = this.expectedDevices()
    const current = this.mlsDevices()
    const suite = this.suite()
    const generation = this.num('generation')
    const epoch = this.num('epoch')
    const removes = this.pendingRemoves().map((d) => ({
      deviceId: d,
      userId: current.get(d)!.userId,
    }))
    const addIds = this.pendingAdds().slice(0, MAX_ADDS_PER_COMMIT)
    const claimed = await Promise.all(
      addIds.map(async (deviceId) => {
        const userId = expected.get(deviceId)!
        const keyPackage = await this.env.directory
          .user(userId)
          .claimKeyPackage({ deviceId, suite })
        return { userId, deviceId, keyPackage }
      }),
    )
    const until = this.env.clock.now() + MISSING_KEY_PACKAGE_GRACE_MS
    for (const c of claimed) {
      if (c.keyPackage) this.env.sql.exec(`DELETE FROM missing_kp WHERE device_id = ?`, c.deviceId)
      else {
        this.env.sql.exec(
          `INSERT OR REPLACE INTO missing_kp (device_id, until) VALUES (?, ?)`,
          c.deviceId,
          until,
        )
      }
    }
    return {
      generation,
      epoch,
      removes,
      adds: claimed.flatMap((c) => (c.keyPackage ? [{ ...c, keyPackage: c.keyPackage }] : [])),
      missingKeyPackages: claimed.filter((c) => !c.keyPackage).map((c) => c.deviceId),
    }
  }

  async commit(input: {
    userId: string
    deviceId: string
    generation: number
    epoch: number
    commit: string
    welcome?: string | undefined
    added: string[]
    removed: string[]
  }): Promise<{ seq: number; epoch: number }> {
    this.access(input.userId, input.deviceId)
    const expected = this.expectedDevices()
    const result = this.env.sql.transaction(() => {
      this.requireInGroup(input.deviceId)
      if (input.generation !== this.num('generation') || input.epoch !== this.num('epoch')) {
        fail(ErrorCode.staleEpoch)
      }
      const adds = new Set(this.pendingAdds())
      const removes = new Set(this.pendingRemoves())
      if (input.added.some((d) => !adds.has(d))) fail(ErrorCode.badRequest)
      if (input.removed.some((d) => !removes.has(d) || d === input.deviceId))
        fail(ErrorCode.badRequest)
      if (new Set(input.added).size !== input.added.length) fail(ErrorCode.badRequest)
      if (input.added.length > 0 && !input.welcome) fail(ErrorCode.badRequest)
      const seq = this.num('last_seq') + 1
      const epoch = input.epoch + 1
      this.env.sql.exec(
        `INSERT INTO messages (seq, generation, epoch, kind, sender_user, sender_device, data, created_at) VALUES (?, ?, ?, 'commit', ?, ?, ?, ?)`,
        seq,
        input.generation,
        input.epoch,
        input.userId,
        input.deviceId,
        fromBase64Url(input.commit),
        this.env.clock.now(),
      )
      this.setMeta('last_seq', seq)
      this.setMeta('epoch', epoch)
      for (const d of input.removed) {
        this.env.sql.exec(`DELETE FROM mls_devices WHERE device_id = ?`, d)
        this.env.sql.exec(`DELETE FROM rejoin WHERE device_id = ?`, d)
        this.env.sql.exec(`DELETE FROM cursors WHERE device_id = ?`, d)
      }
      for (const d of input.added) {
        this.env.sql.exec(
          `INSERT INTO mls_devices (device_id, user_id, joined_seq) VALUES (?, ?, ?)`,
          d,
          expected.get(d)!,
          seq,
        )
        this.env.sql.exec(`INSERT OR REPLACE INTO cursors (device_id, seq) VALUES (?, ?)`, d, seq)
      }
      return { seq, epoch }
    })
    const channelId = this.channelId()
    if (input.welcome && input.added.length > 0) {
      const generation = input.generation
      await Promise.all(
        input.added.map((d) =>
          this.env.directory
            .user(expected.get(d)!)
            .storeWelcome({ deviceId: d, channelId, generation, data: input.welcome! }),
        ),
      )
    }
    await this.emitMessage(result.seq)
    return result
  }

  async send(input: {
    userId: string
    deviceId: string
    generation: number
    epoch: number
    data: string
  }): Promise<{ seq: number }> {
    this.access(input.userId, input.deviceId)
    const seq = this.env.sql.transaction(() => {
      this.requireInGroup(input.deviceId)
      if (input.generation !== this.num('generation') || input.epoch !== this.num('epoch')) {
        fail(ErrorCode.staleEpoch)
      }
      // New messages wait until removed devices are out and new devices are in the group, so
      // removed members cannot read them and new members do not miss them.
      if (this.pendingRemoves().length > 0 || this.blockingAdds().length > 0) {
        fail(ErrorCode.syncRequired)
      }
      const next = this.num('last_seq') + 1
      this.env.sql.exec(
        `INSERT INTO messages (seq, generation, epoch, kind, sender_user, sender_device, data, created_at) VALUES (?, ?, ?, 'app', ?, ?, ?, ?)`,
        next,
        input.generation,
        input.epoch,
        input.userId,
        input.deviceId,
        fromBase64Url(input.data),
        this.env.clock.now(),
      )
      this.setMeta('last_seq', next)
      return next
    })
    await this.emitMessage(seq)
    return { seq }
  }

  private toMessage(row: Record<string, unknown>): StoredMessage {
    return {
      seq: asNumber(row.seq as number),
      generation: asNumber(row.generation as number),
      epoch: asNumber(row.epoch as number),
      kind: asString(row.kind as string) as StoredMessage['kind'],
      senderUserId: asString(row.sender_user as string),
      senderDeviceId: asString(row.sender_device as string),
      data: toBase64Url(asBytes(row.data as Uint8Array)),
      ts: asNumber(row.created_at as number),
    }
  }

  list(input: { userId: string; deviceId: string; after: number; limit: number }): MessagesPage {
    this.access(input.userId, input.deviceId)
    const { joinedSeq } = this.requireInGroup(input.deviceId)
    const from = Math.max(input.after, joinedSeq)
    const limit = Math.min(Math.max(1, input.limit), LIMITS.messagesPerPage)
    const rows = this.env.sql.exec(
      `SELECT seq, generation, epoch, kind, sender_user, sender_device, data, created_at FROM messages WHERE seq > ? AND generation = ? ORDER BY seq ASC LIMIT ?`,
      from,
      this.num('generation'),
      limit,
    )
    return {
      messages: rows.map((r) => this.toMessage(r)),
      lastSeq: this.num('last_seq'),
      deleted: [],
    }
  }

  async deleteMessage(input: { userId: string; deviceId: string; seq: number }): Promise<void> {
    this.access(input.userId, input.deviceId)
    const row = one(
      this.env.sql.exec(`SELECT sender_user, kind FROM messages WHERE seq = ?`, input.seq),
    )
    if (!row) return
    if (asString(row.sender_user) !== input.userId || asString(row.kind) !== 'app')
      fail(ErrorCode.forbidden)
    this.env.sql.exec(`DELETE FROM messages WHERE seq = ?`, input.seq)
    await this.emit({
      v: 1,
      type: 'channel',
      channelId: this.channelId(),
      event: { kind: 'deleted', seq: input.seq },
    })
  }

  ack(input: { userId: string; deviceId: string; seq: number }): void {
    this.access(input.userId, input.deviceId)
    this.requireInGroup(input.deviceId)
    const seq = Math.min(input.seq, this.num('last_seq'))
    this.env.sql.exec(
      `INSERT INTO cursors (device_id, seq) VALUES (?, ?) ON CONFLICT(device_id) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      input.deviceId,
      seq,
    )
    this.prune()
  }

  /** Deletes ciphertexts every device in the group has already fetched, and expired ones. */
  private prune(): void {
    const devices = [...this.mlsDevices().entries()]
    if (devices.length > 0) {
      let min = Number.MAX_SAFE_INTEGER
      for (const [deviceId, info] of devices) {
        const c = one(this.env.sql.exec(`SELECT seq FROM cursors WHERE device_id = ?`, deviceId))
        min = Math.min(min, c ? asNumber(c.seq) : info.joinedSeq)
      }
      this.env.sql.exec(`DELETE FROM messages WHERE seq <= ?`, min)
    }
    const cutoff = this.env.clock.now() - this.env.config.messageRetentionMs
    this.env.sql.exec(`DELETE FROM messages WHERE created_at < ?`, cutoff)
    this.env.sql.exec(`DELETE FROM messages WHERE generation < ?`, this.num('generation'))
  }

  /** Starts a new MLS group, for example to move the channel to another ciphersuite. */
  async resetGroup(input: {
    userId: string
    deviceId: string
    ciphersuite: CiphersuiteName
  }): Promise<ChannelState> {
    this.access(input.userId, input.deviceId)
    const parent = this.parent()
    if (parent.type === 'guild') {
      const role = await this.env.directory.guild(parent.id).roleOf({ userId: input.userId })
      if (role !== 'owner' && role !== 'admin') fail(ErrorCode.forbidden)
    }
    this.startGeneration(input.ciphersuite)
    await this.emit({
      v: 1,
      type: 'channel',
      channelId: this.channelId(),
      event: { kind: 'sync', reason: 'reset' },
    })
    return this.state(input)
  }

  /** A device that lost its group state asks to be removed and added again. */
  async rejoin(input: { userId: string; deviceId: string }): Promise<ChannelState> {
    this.access(input.userId, input.deviceId)
    if (this.mlsDevices().has(input.deviceId)) {
      this.env.sql.exec(`INSERT OR IGNORE INTO rejoin (device_id) VALUES (?)`, input.deviceId)
    }
    this.resetIfOrphaned()
    await this.emit({
      v: 1,
      type: 'channel',
      channelId: this.channelId(),
      event: { kind: 'sync', reason: 'rejoin' },
    })
    return this.state(input)
  }

  async destroy(): Promise<void> {
    if (!this.meta('channel_id')) return
    const sessions = this.env.sql.exec(`SELECT 1 FROM participants`)
    if (sessions.length > 0) {
      this.env.sql.exec(`DELETE FROM participants`)
      await this.emitCall()
    }
    await this.env.sql.deleteAll()
  }

  isMember(input: { userId: string }): boolean {
    return !!one(this.env.sql.exec(`SELECT 1 FROM members WHERE user_id = ?`, input.userId))
  }

  // ---------- Realtime fan-out ----------

  private async emitMessage(seq: number): Promise<void> {
    const row = one(
      this.env.sql.exec(
        `SELECT seq, generation, epoch, kind, sender_user, sender_device, data, created_at FROM messages WHERE seq = ?`,
        seq,
      ),
    )
    if (!row) return
    await this.emit({
      v: 1,
      type: 'channel',
      channelId: this.channelId(),
      event: { kind: 'message', message: this.toMessage(row) },
    })
  }

  private async emit(event: ServerEvent): Promise<void> {
    const parent = this.parent()
    if (parent.type === 'guild') {
      await this.env.directory.guild(parent.id).relay({ event })
    } else {
      const users = this.env.sql.exec(`SELECT user_id FROM members`).map((r) => asString(r.user_id))
      await Promise.all(users.map((u) => this.env.directory.user(u).deliver({ event })))
    }
  }

  // ---------- Calls ----------

  private participants(): CallParticipant[] {
    return this.env.sql
      .exec(
        `SELECT device_id, user_id, muted, camera, screen, tracks FROM participants ORDER BY rowid`,
      )
      .map((r) => ({
        userId: asString(r.user_id),
        deviceId: asString(r.device_id),
        muted: asNumber(r.muted) === 1,
        camera: asNumber(r.camera) === 1,
        screen: asNumber(r.screen) === 1,
        tracks: (JSON.parse(asString(r.tracks)) as PushedTrack[]).map((t) => t.kind),
      }))
  }

  private async emitCall(): Promise<void> {
    const parent = this.parent()
    if (parent.type !== 'guild') return
    await this.env.directory
      .guild(parent.id)
      .setCall({ channelId: this.channelId(), participants: this.participants() })
  }

  private participant(deviceId: string) {
    const row = one(
      this.env.sql.exec(
        `SELECT session_id, tracks, pulled FROM participants WHERE device_id = ?`,
        deviceId,
      ),
    )
    if (!row) fail(ErrorCode.notFound)
    return {
      sessionId: asString(row.session_id),
      tracks: JSON.parse(asString(row.tracks)) as PushedTrack[],
      pulled: JSON.parse(asString(row.pulled)) as PulledTrackRow[],
    }
  }

  private dropStaleParticipants(): boolean {
    const cutoff = this.env.clock.now() - this.env.config.callHeartbeatMs * 3
    const stale = this.env.sql.exec(
      `SELECT device_id FROM participants WHERE last_heartbeat < ?`,
      cutoff,
    )
    if (stale.length === 0) return false
    this.env.sql.exec(`DELETE FROM participants WHERE last_heartbeat < ?`, cutoff)
    return true
  }

  async callJoin(input: { userId: string; deviceId: string }): Promise<CallJoinResponse> {
    this.access(input.userId, input.deviceId)
    if (this.kind() !== 'voice') fail(ErrorCode.badRequest)
    if (!this.env.media.available) fail(ErrorCode.mediaUnavailable)
    if ((await this.env.directory.usage().status()).exceeded) fail(ErrorCode.budgetExceeded)
    this.dropStaleParticipants()
    const others = this.participants().filter((p) => p.deviceId !== input.deviceId)
    if (others.length >= LIMITS.callParticipants) fail(ErrorCode.limitReached)
    const { sessionId } = await this.env.media.createSession()
    const now = this.env.clock.now()
    this.env.sql.exec(
      `INSERT OR REPLACE INTO participants (device_id, user_id, session_id, muted, camera, screen, tracks, pulled, last_heartbeat, last_accounted) VALUES (?, ?, ?, 0, 0, 0, '[]', '[]', ?, ?)`,
      input.deviceId,
      input.userId,
      sessionId,
      now,
      now,
    )
    this.env.scheduler.setAlarm(now + this.env.config.callHeartbeatMs * 3)
    await this.emitCall()
    return {
      sessionId,
      iceServers: this.env.media.iceServers(),
      participants: this.participants(),
      limits: this.env.config.callLimits,
    }
  }

  async callPush(input: {
    userId: string
    deviceId: string
    sdp: string
    tracks: { mid: string; kind: TrackKind }[]
  }): Promise<{ sdp: string }> {
    this.access(input.userId, input.deviceId)
    const me = this.participant(input.deviceId)
    const pushed = input.tracks.map((t) => ({ ...t, trackName: `${input.deviceId}-${t.kind}` }))
    const { sdpAnswer } = await this.env.media.pushTracks(
      me.sessionId,
      input.sdp,
      pushed.map((t) => ({ mid: t.mid, trackName: t.trackName })),
    )
    const kinds = new Set(pushed.map((t) => t.kind))
    const tracks = [...me.tracks.filter((t) => !kinds.has(t.kind)), ...pushed]
    this.env.sql.exec(
      `UPDATE participants SET tracks = ? WHERE device_id = ?`,
      JSON.stringify(tracks),
      input.deviceId,
    )
    await this.emitCall()
    return { sdp: sdpAnswer }
  }

  async callPull(input: {
    userId: string
    deviceId: string
    tracks: { deviceId: string; kind: TrackKind }[]
  }): Promise<PullResponse> {
    this.access(input.userId, input.deviceId)
    const me = this.participant(input.deviceId)
    const refs = input.tracks.map((t) => {
      if (t.deviceId === input.deviceId) fail(ErrorCode.badRequest)
      const other = this.participant(t.deviceId)
      const track = other.tracks.find((x) => x.kind === t.kind)
      if (!track) fail(ErrorCode.notFound)
      return {
        sessionId: other.sessionId,
        trackName: track.trackName,
        deviceId: t.deviceId,
        kind: t.kind,
      }
    })
    const result = await this.env.media.pullTracks(
      me.sessionId,
      refs.map((r) => ({ sessionId: r.sessionId, trackName: r.trackName })),
    )
    const tracks: PulledTrackRow[] = []
    for (const t of result.tracks) {
      if (t.error) continue
      const ref = refs.find((r) => r.trackName === t.trackName && r.sessionId === t.sessionId)
      if (ref) tracks.push({ mid: t.mid, deviceId: ref.deviceId, kind: ref.kind })
    }
    const current = this.participant(input.deviceId)
    this.env.sql.exec(
      `UPDATE participants SET pulled = ? WHERE device_id = ?`,
      JSON.stringify([
        ...current.pulled.filter((p) => !tracks.some((t) => t.mid === p.mid)),
        ...tracks,
      ]),
      input.deviceId,
    )
    return {
      sdp: result.sdpOffer,
      requiresImmediateRenegotiation: result.requiresImmediateRenegotiation,
      tracks,
    }
  }

  async callRenegotiate(input: { userId: string; deviceId: string; sdp: string }): Promise<void> {
    this.access(input.userId, input.deviceId)
    const me = this.participant(input.deviceId)
    await this.env.media.renegotiate(me.sessionId, input.sdp)
  }

  async callClose(input: {
    userId: string
    deviceId: string
    mids: string[]
    sdp?: string | undefined
  }): Promise<{ sdp: string | null }> {
    this.access(input.userId, input.deviceId)
    const me = this.participant(input.deviceId)
    const result = await this.env.media.closeTracks(me.sessionId, input.mids, input.sdp)
    const mids = new Set(input.mids)
    this.env.sql.exec(
      `UPDATE participants SET tracks = ?, pulled = ? WHERE device_id = ?`,
      JSON.stringify(me.tracks.filter((t) => !mids.has(t.mid))),
      JSON.stringify(me.pulled.filter((t) => !mids.has(t.mid))),
      input.deviceId,
    )
    await this.emitCall()
    return { sdp: result.sdpAnswer }
  }

  async callUpdate(input: {
    userId: string
    deviceId: string
    muted: boolean
    camera: boolean
    screen: boolean
  }): Promise<void> {
    this.access(input.userId, input.deviceId)
    this.participant(input.deviceId)
    this.env.sql.exec(
      `UPDATE participants SET muted = ?, camera = ?, screen = ? WHERE device_id = ?`,
      input.muted ? 1 : 0,
      input.camera ? 1 : 0,
      input.screen ? 1 : 0,
      input.deviceId,
    )
    await this.emitCall()
  }

  /** Counts the estimated egress of this device's received tracks against the monthly budget. */
  async callHeartbeat(input: {
    userId: string
    deviceId: string
  }): Promise<{ budgetExceeded: boolean }> {
    this.access(input.userId, input.deviceId)
    const me = this.participant(input.deviceId)
    const now = this.env.clock.now()
    const row = one(
      this.env.sql.exec(
        `SELECT last_accounted FROM participants WHERE device_id = ?`,
        input.deviceId,
      ),
    )
    const elapsed = Math.min(
      now - asNumber(row?.last_accounted),
      this.env.config.callHeartbeatMs * 2,
    )
    const limits = this.env.config.callLimits
    const bitrate = me.pulled.reduce(
      (sum, t) =>
        sum +
        (t.kind === 'audio'
          ? limits.audioBitrate
          : t.kind === 'video'
            ? limits.videoBitrate
            : limits.screenBitrate),
      0,
    )
    const bytes = Math.ceil(((Math.max(0, elapsed) / 1000) * bitrate) / 8)
    this.env.sql.exec(
      `UPDATE participants SET last_heartbeat = ?, last_accounted = ? WHERE device_id = ?`,
      now,
      now,
      input.deviceId,
    )
    const usage = await this.env.directory.usage().add({ bytes })
    if (this.dropStaleParticipants()) await this.emitCall()
    return { budgetExceeded: usage.exceeded }
  }

  async callLeave(input: { userId: string; deviceId: string }): Promise<void> {
    this.access(input.userId, input.deviceId)
    this.env.sql.exec(`DELETE FROM participants WHERE device_id = ?`, input.deviceId)
    await this.emitCall()
  }

  // ---------- Housekeeping ----------

  async alarm(): Promise<void> {
    if (!this.meta('channel_id')) return
    this.prune()
    if (this.dropStaleParticipants()) await this.emitCall()
    const hasCall = this.env.sql.exec(`SELECT 1 FROM participants LIMIT 1`).length > 0
    this.env.scheduler.setAlarm(
      this.env.clock.now() + (hasCall ? this.env.config.callHeartbeatMs * 3 : DAY),
    )
  }
}
