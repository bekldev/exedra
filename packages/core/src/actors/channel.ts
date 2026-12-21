import {
  type CallJoinResponse,
  type CallParticipant,
  type ChangesPage,
  type ChannelKind,
  type MessagesPage,
  type PullResponse,
  type Role,
  type SpaceEvent,
  type StoredMessage,
  type StoredReaction,
  type TrackKind,
  ErrorCode,
  LIMITS,
  fromBase64Url,
  toBase64Url,
} from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import { TokenBuckets, asBytes, asNumber, asString, migrate, one } from '../util.ts'

/*
 * One actor per channel. It keeps the channel's messages for good, as ciphertexts that only
 * members with the space keys can open, and runs the channel's calls. The API checks with the
 * space actor that the caller is a member before it calls in here.
 *
 * Encrypted files live in actors of their own. This actor keeps track of them: who uploaded a
 * file and which message it belongs to, so that it disappears together with the message.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, msg_id TEXT NOT NULL UNIQUE, key_index INTEGER NOT NULL, member_id TEXT NOT NULL, mdid TEXT NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, edited_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS participants (mdid TEXT PRIMARY KEY, member_id TEXT NOT NULL, session_id TEXT NOT NULL, muted INTEGER NOT NULL, camera INTEGER NOT NULL, screen INTEGER NOT NULL, tracks TEXT NOT NULL, pulled TEXT NOT NULL, last_heartbeat INTEGER NOT NULL, last_accounted INTEGER NOT NULL)`,
  // Without a seq, the file is an upload that no message refers to yet.
  `CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, seq INTEGER, member_id TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS files_seq ON files (seq)`,
  // One row per member and message, whatever and however much they reacted with.
  `CREATE TABLE IF NOT EXISTS reactions (seq INTEGER NOT NULL, member_id TEXT NOT NULL, mdid TEXT NOT NULL, key_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (seq, member_id))`,
  // The last edit or deletion of a message, numbered in the order in which they happened.
  `CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY, n INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS changes_n ON changes (n)`,
]

const DAY = 86_400_000
const FILES_PER_PURGE = 40
const PURGE_RETRY_MS = 60_000

const COLUMNS = `seq, msg_id, key_index, member_id, mdid, data, created_at, edited_at`

/** A member device, as the API established it from a member token. */
export interface Caller {
  spaceId: string
  memberId: string
  mdid: string
}

interface PushedTrack {
  kind: TrackKind
  mid: string
  trackName: string
}
interface PulledTrackRow {
  mid: string
  mdid: string
  kind: TrackKind
}

export class ChannelActor {
  private readonly limits = new TokenBuckets(30, 3)
  private purging: Promise<void> | null = null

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

  private channelId(): string {
    const id = this.meta('channel_id')
    if (!id) fail(ErrorCode.notFound)
    return id
  }

  private spaceId(): string {
    const id = this.meta('space_id')
    if (!id) fail(ErrorCode.notFound)
    return id
  }

  private kind(): ChannelKind {
    return (this.meta('kind') ?? 'text') as ChannelKind
  }

  private lastSeq(): number {
    return Number(this.meta('last_seq') ?? 0)
  }

  /** The caller's space must own this channel. */
  private access(caller: Caller): void {
    if (this.spaceId() !== caller.spaceId || this.meta('destroyed')) fail(ErrorCode.notFound)
  }

  setup(input: { spaceId: string; channelId: string; kind: ChannelKind }): void {
    const existing = this.meta('space_id')
    if (existing) {
      if (existing !== input.spaceId || this.meta('channel_id') !== input.channelId) {
        fail(ErrorCode.conflict)
      }
      return
    }
    this.env.sql.transaction(() => {
      this.setMeta('space_id', input.spaceId)
      this.setMeta('channel_id', input.channelId)
      this.setMeta('kind', input.kind)
      this.setMeta('last_seq', 0)
    })
  }

  async destroy(): Promise<void> {
    if (!this.meta('channel_id')) return
    if (this.env.sql.exec(`SELECT 1 FROM participants LIMIT 1`).length > 0) {
      this.env.sql.exec(`DELETE FROM participants`)
      await this.emitCall().catch(() => undefined)
    }
    if (this.env.sql.exec(`SELECT 1 FROM files LIMIT 1`).length === 0) {
      await this.env.sql.deleteAll()
      return
    }
    // The list of files stays until each of them is gone.
    this.env.sql.transaction(() => {
      this.env.sql.exec(`DELETE FROM messages`)
      this.env.sql.exec(`DELETE FROM reactions`)
      this.env.sql.exec(`DELETE FROM changes`)
      this.env.sql.exec(`UPDATE files SET deleted = 1`)
      this.setMeta('destroyed', 1)
    })
    this.purgeSoon()
  }

  // ---------- Messages ----------

  private toMessage(row: Record<string, unknown>, reactions: StoredReaction[]): StoredMessage {
    return {
      seq: asNumber(row.seq as number),
      msgId: asString(row.msg_id as string),
      keyIndex: asNumber(row.key_index as number),
      memberId: asString(row.member_id as string),
      mdid: asString(row.mdid as string),
      data: toBase64Url(asBytes(row.data as Uint8Array)),
      ts: asNumber(row.created_at as number),
      editedTs: typeof row.edited_at === 'number' ? row.edited_at : null,
      reactions,
    }
  }

  /** The reactions to all messages between two numbers, by message. */
  private reactions(from: number, to: number): Map<number, StoredReaction[]> {
    const found = new Map<number, StoredReaction[]>()
    for (const row of this.env.sql.exec(
      `SELECT seq, member_id, mdid, key_index, data FROM reactions WHERE seq BETWEEN ? AND ? ORDER BY rowid`,
      from,
      to,
    )) {
      const seq = asNumber(row.seq)
      const list = found.get(seq) ?? []
      list.push({
        memberId: asString(row.member_id),
        mdid: asString(row.mdid),
        keyIndex: asNumber(row.key_index),
        data: toBase64Url(asBytes(row.data)),
      })
      found.set(seq, list)
    }
    return found
  }

  private message(seq: number): StoredMessage | null {
    const row = one(this.env.sql.exec(`SELECT ${COLUMNS} FROM messages WHERE seq = ?`, seq))
    return row ? this.toMessage(row, this.reactions(seq, seq).get(seq) ?? []) : null
  }

  private async emit(event: SpaceEvent): Promise<void> {
    await this.env.directory.space(this.spaceId()).relay({ event })
  }

  async send(
    input: Caller & {
      keyIndex: number
      msgId: string
      data: string
      files?: string[] | undefined
    },
  ): Promise<StoredMessage> {
    this.access(input)
    if (this.kind() !== 'text') fail(ErrorCode.badRequest)
    if (!this.limits.take(input.memberId, this.env.clock.now())) fail(ErrorCode.rateLimited)
    const files = [...new Set(input.files ?? [])]
    for (const id of files) this.upload(input, id)
    const complete = await Promise.all(files.map((id) => this.env.directory.file(id).complete()))
    if (complete.includes(false)) fail(ErrorCode.badRequest)
    const seq = this.env.sql.transaction(() => {
      if (one(this.env.sql.exec(`SELECT 1 FROM messages WHERE msg_id = ?`, input.msgId))) {
        fail(ErrorCode.conflict)
      }
      const next = this.lastSeq() + 1
      this.env.sql.exec(
        `INSERT INTO messages (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        next,
        input.msgId,
        input.keyIndex,
        input.memberId,
        input.mdid,
        fromBase64Url(input.data),
        this.env.clock.now(),
      )
      for (const id of files) {
        this.upload(input, id)
        this.env.sql.exec(`UPDATE files SET seq = ? WHERE id = ?`, next, id)
      }
      this.setMeta('last_seq', next)
      return next
    })
    const message = this.message(seq)!
    await this.emit({ v: 2, type: 'message', channelId: this.channelId(), message })
    return message
  }

  /** Pages through the history: the newest page, older pages with `before`, newer with `after`. */
  list(input: Caller & { before?: number | undefined; after?: number | undefined; limit: number }) {
    this.access(input)
    const limit = Math.min(Math.max(1, input.limit), LIMITS.messagesPerPage)
    let rows
    if (input.after !== undefined) {
      rows = this.env.sql.exec(
        `SELECT ${COLUMNS} FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
        input.after,
        limit,
      )
    } else {
      rows = this.env.sql
        .exec(
          `SELECT ${COLUMNS} FROM messages WHERE seq < ? ORDER BY seq DESC LIMIT ?`,
          input.before ?? Number.MAX_SAFE_INTEGER,
          limit,
        )
        .reverse()
    }
    const first = rows.length > 0 ? asNumber(rows[0]!.seq) : undefined
    const reactions =
      first === undefined
        ? new Map<number, StoredReaction[]>()
        : this.reactions(first, asNumber(rows[rows.length - 1]!.seq))
    const messages = rows.map((r) => this.toMessage(r, reactions.get(asNumber(r.seq)) ?? []))
    const more =
      first !== undefined &&
      this.env.sql.exec(`SELECT 1 FROM messages WHERE seq < ? LIMIT 1`, first).length > 0
    const page: MessagesPage = { messages, lastSeq: this.lastSeq(), more }
    return page
  }

  private changed(seq: number): void {
    const n = Number(this.meta('last_change') ?? 0) + 1
    this.env.sql.exec(`INSERT OR REPLACE INTO changes (seq, n) VALUES (?, ?)`, seq, n)
    this.setMeta('last_change', n)
  }

  /** Edits and deletions after a cursor. Without one, only where to start from now on. */
  changes(input: Caller & { after?: number | undefined }): ChangesPage {
    this.access(input)
    const newest = Number(this.meta('last_change') ?? 0)
    const rows =
      input.after === undefined
        ? []
        : this.env.sql.exec(
            `SELECT seq, n FROM changes WHERE n > ? ORDER BY n LIMIT ?`,
            input.after,
            LIMITS.messagesPerPage,
          )
    const last = rows[rows.length - 1]
    const cursor = last ? asNumber(last.n) : newest
    return {
      changes: rows.map((r) => {
        const seq = asNumber(r.seq)
        return { seq, message: this.message(seq) }
      }),
      cursor,
      lastSeq: this.lastSeq(),
      more: cursor < newest,
    }
  }

  /** The author replaces the ciphertext with a new revision, encrypted with the current key. */
  async edit(input: Caller & { seq: number; keyIndex: number; data: string }): Promise<void> {
    this.access(input)
    if (!this.limits.take(input.memberId, this.env.clock.now())) fail(ErrorCode.rateLimited)
    const row = one(
      this.env.sql.exec(`SELECT member_id, mdid FROM messages WHERE seq = ?`, input.seq),
    )
    if (!row) fail(ErrorCode.notFound)
    if (asString(row.member_id) !== input.memberId) fail(ErrorCode.forbidden)
    this.env.sql.transaction(() => {
      this.env.sql.exec(
        `UPDATE messages SET data = ?, key_index = ?, mdid = ?, edited_at = ? WHERE seq = ?`,
        fromBase64Url(input.data),
        input.keyIndex,
        input.mdid,
        this.env.clock.now(),
        input.seq,
      )
      this.changed(input.seq)
    })
    const message = this.message(input.seq)!
    await this.emit({ v: 2, type: 'message_updated', channelId: this.channelId(), message })
  }

  /** Authors delete their own messages; owners and admins can delete any. */
  async deleteMessage(input: Caller & { seq: number; role: Role }): Promise<void> {
    this.access(input)
    const row = one(this.env.sql.exec(`SELECT member_id FROM messages WHERE seq = ?`, input.seq))
    if (!row) return
    const own = asString(row.member_id) === input.memberId
    if (!own && input.role !== 'owner' && input.role !== 'admin') fail(ErrorCode.forbidden)
    this.env.sql.transaction(() => {
      this.env.sql.exec(`DELETE FROM messages WHERE seq = ?`, input.seq)
      this.env.sql.exec(`DELETE FROM reactions WHERE seq = ?`, input.seq)
      this.changed(input.seq)
      this.env.sql.exec(`UPDATE files SET deleted = 1 WHERE seq = ?`, input.seq)
    })
    this.purgeSoon()
    await this.emit({ v: 2, type: 'message_deleted', channelId: this.channelId(), seq: input.seq })
  }

  /** Replaces the member's reaction to a message, or removes it if there is no new one. */
  async react(
    input: Caller & { seq: number; reaction: { keyIndex: number; data: string } | null },
  ): Promise<void> {
    this.access(input)
    if (!this.limits.take(input.memberId, this.env.clock.now())) fail(ErrorCode.rateLimited)
    if (!one(this.env.sql.exec(`SELECT 1 FROM messages WHERE seq = ?`, input.seq))) {
      fail(ErrorCode.notFound)
    }
    const { memberId, mdid, seq } = input
    if (input.reaction) {
      // An update keeps the row, so the order of the reactions stays the same.
      this.env.sql.exec(
        `INSERT INTO reactions (seq, member_id, mdid, key_index, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (seq, member_id) DO UPDATE SET mdid = excluded.mdid, key_index = excluded.key_index, data = excluded.data`,
        seq,
        memberId,
        mdid,
        input.reaction.keyIndex,
        fromBase64Url(input.reaction.data),
      )
    } else {
      this.env.sql.exec(`DELETE FROM reactions WHERE seq = ? AND member_id = ?`, seq, memberId)
    }
    await this.emit({
      v: 2,
      type: 'reaction',
      channelId: this.channelId(),
      seq,
      memberId,
      reaction: input.reaction && { memberId, mdid, ...input.reaction },
    })
  }

  // ---------- Files ----------

  /** An upload of this member that no message refers to yet. */
  private upload(caller: Caller, id: string): { size: number } {
    const row = one(
      this.env.sql.exec(
        `SELECT size FROM files WHERE id = ? AND member_id = ? AND seq IS NULL AND deleted = 0`,
        id,
        caller.memberId,
      ),
    )
    if (!row) fail(ErrorCode.notFound)
    return { size: asNumber(row.size) }
  }

  async startUpload(input: Caller & { id: string; size: number }): Promise<void> {
    this.access(input)
    if (this.kind() !== 'text') fail(ErrorCode.badRequest)
    const now = this.env.clock.now()
    this.purgeSoon()
    const pending = one(
      this.env.sql.exec(
        `SELECT COUNT(*) AS n FROM files WHERE member_id = ? AND seq IS NULL AND deleted = 0`,
        input.memberId,
      ),
    )
    const today = one(
      this.env.sql.exec(
        `SELECT SUM(size) AS n FROM files WHERE member_id = ? AND created_at > ?`,
        input.memberId,
        now - DAY,
      ),
    )
    if (
      asNumber(pending?.n) >= LIMITS.pendingFilesPerMember ||
      asNumber(today?.n ?? 0) + input.size > this.env.config.filesPerMemberDayBytes
    ) {
      fail(ErrorCode.limitReached)
    }
    if (one(this.env.sql.exec(`SELECT 1 FROM files WHERE id = ?`, input.id))) {
      fail(ErrorCode.conflict)
    }
    this.env.sql.exec(
      `INSERT INTO files (id, member_id, size, created_at) VALUES (?, ?, ?, ?)`,
      input.id,
      input.memberId,
      input.size,
      now,
    )
    if (!(await this.env.directory.usage().reserveStorage({ bytes: input.size }))) {
      this.env.sql.exec(`DELETE FROM files WHERE id = ?`, input.id)
      fail(ErrorCode.storageFull)
    }
    await this.env.directory.file(input.id).setup({ size: input.size })
    this.schedule()
  }

  authorizeUpload(input: Caller & { id: string }): void {
    this.access(input)
    this.upload(input, input.id)
  }

  cancelUpload(input: Caller & { id: string }): void {
    this.access(input)
    this.upload(input, input.id)
    this.env.sql.exec(`UPDATE files SET deleted = 1 WHERE id = ?`, input.id)
    this.purgeSoon()
  }

  /** Members can read the files of all messages, and an upload only its author. */
  authorizeDownload(input: Caller & { id: string }): void {
    this.access(input)
    const found = one(
      this.env.sql.exec(
        `SELECT 1 FROM files WHERE id = ? AND deleted = 0 AND (seq IS NOT NULL OR member_id = ?)`,
        input.id,
        input.memberId,
      ),
    )
    if (!found) fail(ErrorCode.notFound)
  }

  /** Deletes files without a message. The alarm tries again if this does not get through. */
  private purgeSoon(): void {
    this.env.sql.exec(
      `UPDATE files SET deleted = 1 WHERE seq IS NULL AND created_at < ?`,
      this.env.clock.now() - this.env.config.uploadTtlMs,
    )
    if (this.env.sql.exec(`SELECT 1 FROM files WHERE deleted = 1 LIMIT 1`).length === 0) return
    this.schedule()
    this.env.scheduler.background(this.purge())
  }

  private purge(): Promise<void> {
    this.purging ??= this.purgeFiles().finally(() => {
      this.purging = null
    })
    return this.purging
  }

  private async purgeFiles(): Promise<void> {
    const rows = this.env.sql.exec(
      `SELECT id, size FROM files WHERE deleted = 1 LIMIT ?`,
      FILES_PER_PURGE,
    )
    const results = await Promise.allSettled(
      rows.map((r) => this.env.directory.file(asString(r.id)).destroy()),
    )
    const gone = rows.filter((_, i) => results[i]!.status === 'fulfilled')
    for (const r of gone) this.env.sql.exec(`DELETE FROM files WHERE id = ?`, asString(r.id))
    const bytes = gone.reduce((sum, r) => sum + asNumber(r.size), 0)
    if (bytes > 0) await this.env.directory.usage().releaseStorage({ bytes })
    if (this.env.sql.exec(`SELECT 1 FROM files WHERE deleted = 1 LIMIT 1`).length > 0) {
      this.env.scheduler.setAlarm(
        this.env.clock.now() + (gone.length === rows.length ? 0 : PURGE_RETRY_MS),
      )
    } else if (this.meta('destroyed')) {
      await this.env.sql.deleteAll()
    }
  }

  // ---------- Calls ----------

  private participants(): CallParticipant[] {
    return this.env.sql
      .exec(
        `SELECT mdid, member_id, muted, camera, screen, tracks FROM participants ORDER BY rowid`,
      )
      .map((r) => ({
        memberId: asString(r.member_id),
        mdid: asString(r.mdid),
        muted: asNumber(r.muted) === 1,
        camera: asNumber(r.camera) === 1,
        screen: asNumber(r.screen) === 1,
        tracks: (JSON.parse(asString(r.tracks)) as PushedTrack[]).map((t) => t.kind),
      }))
  }

  private async emitCall(): Promise<void> {
    await this.env.directory
      .space(this.spaceId())
      .setCall({ channelId: this.channelId(), participants: this.participants() })
  }

  private participant(mdid: string) {
    const row = one(
      this.env.sql.exec(`SELECT session_id, tracks, pulled FROM participants WHERE mdid = ?`, mdid),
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
      `SELECT mdid FROM participants WHERE last_heartbeat < ?`,
      cutoff,
    )
    if (stale.length === 0) return false
    this.env.sql.exec(`DELETE FROM participants WHERE last_heartbeat < ?`, cutoff)
    return true
  }

  async callJoin(input: Caller): Promise<CallJoinResponse> {
    this.access(input)
    if (this.kind() !== 'voice') fail(ErrorCode.badRequest)
    if (!this.env.media.available) fail(ErrorCode.mediaUnavailable)
    if ((await this.env.directory.usage().status()).exceeded) fail(ErrorCode.budgetExceeded)
    this.dropStaleParticipants()
    const others = this.participants().filter((p) => p.mdid !== input.mdid)
    if (others.length >= LIMITS.callParticipants) fail(ErrorCode.limitReached)
    const { sessionId } = await this.env.media.createSession()
    const now = this.env.clock.now()
    this.env.sql.exec(
      `INSERT OR REPLACE INTO participants (mdid, member_id, session_id, muted, camera, screen, tracks, pulled, last_heartbeat, last_accounted) VALUES (?, ?, ?, 0, 0, 0, '[]', '[]', ?, ?)`,
      input.mdid,
      input.memberId,
      sessionId,
      now,
      now,
    )
    this.schedule()
    await this.emitCall()
    return {
      sessionId,
      iceServers: this.env.media.iceServers(),
      participants: this.participants(),
      limits: this.env.config.callLimits,
    }
  }

  async callPush(input: {
    spaceId: string
    memberId: string
    mdid: string
    sdp: string
    tracks: { mid: string; kind: TrackKind }[]
  }): Promise<{ sdp: string }> {
    this.access(input)
    const me = this.participant(input.mdid)
    const pushed = input.tracks.map((t) => ({ ...t, trackName: `${input.mdid}-${t.kind}` }))
    const { sdpAnswer } = await this.env.media.pushTracks(
      me.sessionId,
      input.sdp,
      pushed.map((t) => ({ mid: t.mid, trackName: t.trackName })),
    )
    const kinds = new Set(pushed.map((t) => t.kind))
    const tracks = [...me.tracks.filter((t) => !kinds.has(t.kind)), ...pushed]
    this.env.sql.exec(
      `UPDATE participants SET tracks = ? WHERE mdid = ?`,
      JSON.stringify(tracks),
      input.mdid,
    )
    await this.emitCall()
    return { sdp: sdpAnswer }
  }

  async callPull(input: {
    spaceId: string
    memberId: string
    mdid: string
    tracks: { mdid: string; kind: TrackKind }[]
  }): Promise<PullResponse> {
    this.access(input)
    const me = this.participant(input.mdid)
    const refs = input.tracks.map((t) => {
      if (t.mdid === input.mdid) fail(ErrorCode.badRequest)
      const other = this.participant(t.mdid)
      const track = other.tracks.find((x) => x.kind === t.kind)
      if (!track) fail(ErrorCode.notFound)
      return {
        sessionId: other.sessionId,
        trackName: track.trackName,
        mdid: t.mdid,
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
      if (ref) tracks.push({ mid: t.mid, mdid: ref.mdid, kind: ref.kind })
    }
    const current = this.participant(input.mdid)
    this.env.sql.exec(
      `UPDATE participants SET pulled = ? WHERE mdid = ?`,
      JSON.stringify([
        ...current.pulled.filter((p) => !tracks.some((t) => t.mid === p.mid)),
        ...tracks,
      ]),
      input.mdid,
    )
    return {
      sdp: result.sdpOffer,
      requiresImmediateRenegotiation: result.requiresImmediateRenegotiation,
      tracks,
    }
  }

  async callRenegotiate(input: Caller & { sdp: string }): Promise<void> {
    this.access(input)
    const me = this.participant(input.mdid)
    await this.env.media.renegotiate(me.sessionId, input.sdp)
  }

  async callClose(input: {
    spaceId: string
    memberId: string
    mdid: string
    mids: string[]
    sdp?: string | undefined
  }): Promise<{ sdp: string | null }> {
    this.access(input)
    const me = this.participant(input.mdid)
    const result = await this.env.media.closeTracks(me.sessionId, input.mids, input.sdp)
    const mids = new Set(input.mids)
    this.env.sql.exec(
      `UPDATE participants SET tracks = ?, pulled = ? WHERE mdid = ?`,
      JSON.stringify(me.tracks.filter((t) => !mids.has(t.mid))),
      JSON.stringify(me.pulled.filter((t) => !mids.has(t.mid))),
      input.mdid,
    )
    await this.emitCall()
    return { sdp: result.sdpAnswer }
  }

  async callUpdate(input: {
    spaceId: string
    memberId: string
    mdid: string
    muted: boolean
    camera: boolean
    screen: boolean
  }): Promise<void> {
    this.access(input)
    this.participant(input.mdid)
    this.env.sql.exec(
      `UPDATE participants SET muted = ?, camera = ?, screen = ? WHERE mdid = ?`,
      input.muted ? 1 : 0,
      input.camera ? 1 : 0,
      input.screen ? 1 : 0,
      input.mdid,
    )
    await this.emitCall()
  }

  /** Counts the estimated egress of this device's received tracks against the monthly budget. */
  async callHeartbeat(input: {
    spaceId: string
    memberId: string
    mdid: string
  }): Promise<{ budgetExceeded: boolean }> {
    this.access(input)
    const me = this.participant(input.mdid)
    const now = this.env.clock.now()
    const row = one(
      this.env.sql.exec(`SELECT last_accounted FROM participants WHERE mdid = ?`, input.mdid),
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
      `UPDATE participants SET last_heartbeat = ?, last_accounted = ? WHERE mdid = ?`,
      now,
      now,
      input.mdid,
    )
    const usage = await this.env.directory.usage().add({ bytes })
    if (this.dropStaleParticipants()) await this.emitCall()
    return { budgetExceeded: usage.exceeded }
  }

  async callLeave(input: Caller): Promise<void> {
    this.access(input)
    this.env.sql.exec(`DELETE FROM participants WHERE mdid = ?`, input.mdid)
    await this.emitCall()
  }

  async dropParticipants(input: { mdids: string[] }): Promise<void> {
    if (!this.meta('channel_id')) return
    let changed = false
    for (const mdid of input.mdids) {
      if (one(this.env.sql.exec(`SELECT 1 FROM participants WHERE mdid = ?`, mdid))) {
        this.env.sql.exec(`DELETE FROM participants WHERE mdid = ?`, mdid)
        changed = true
      }
    }
    if (changed) await this.emitCall()
  }

  // ---------- Housekeeping ----------

  /** Sets the actor's only alarm to whatever is due first. */
  private schedule(): void {
    const now = this.env.clock.now()
    const heartbeat = one(this.env.sql.exec(`SELECT MIN(last_heartbeat) AS t FROM participants`))?.t
    const upload = one(
      this.env.sql.exec(`SELECT MIN(created_at) AS t FROM files WHERE seq IS NULL AND deleted = 0`),
    )?.t
    const due: number[] = []
    if (typeof heartbeat === 'number') due.push(heartbeat + this.env.config.callHeartbeatMs * 3 + 1)
    if (typeof upload === 'number') due.push(upload + this.env.config.uploadTtlMs + 1)
    if (this.env.sql.exec(`SELECT 1 FROM files WHERE deleted = 1 LIMIT 1`).length > 0) {
      due.push(now + PURGE_RETRY_MS)
    }
    if (due.length > 0) this.env.scheduler.setAlarm(Math.max(now, Math.min(...due)))
  }

  async alarm(): Promise<void> {
    if (!this.meta('channel_id')) return
    if (this.dropStaleParticipants()) await this.emitCall()
    this.schedule()
    this.purgeSoon()
    await this.purging
  }
}
