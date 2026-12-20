import {
  type AccountEvent,
  type AccountResponse,
  type DeviceInfo,
  type KeyringItem,
  type RenewKeyRequest,
  type UnlockKind,
  ErrorCode,
  LIMITS,
  fromBase64Url,
  toBase64Url,
} from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import type { PasskeyCredential, SocketAttachment } from '../ports.ts'
import { TokenBuckets, asBytes, asNumber, asString, dayOf, migrate, one } from '../util.ts'

/*
 * One actor per account. It knows the account's passkeys, devices and sessions, and stores the
 * keyring: items encrypted with the account key, which the server never sees. It does not know
 * which spaces the account belongs to or what the person is called.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_day INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, wrapped_key TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, credential_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS used_challenges (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS keyring (id TEXT PRIMARY KEY, version INTEGER NOT NULL, data BLOB NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, proof_hash TEXT NOT NULL, transfer TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS device_keys (device_id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tickets (day INTEGER PRIMARY KEY, n INTEGER NOT NULL)`,
]

export interface NewSession {
  credential: PasskeyCredential
  deviceId: string
  deviceLabel: string
  sessionId: string
  sessionExpiresAt: number
  challengeHash: string
}

export class AccountActor {
  private readonly limits = new TokenBuckets(120, 20)

  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
    migrate(env.sql, SCHEMA)
  }

  private meta(key: string): string | undefined {
    return one(this.env.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, key))?.v
  }

  private setMeta(key: string, value: string | null): void {
    if (value === null) this.env.sql.exec(`DELETE FROM meta WHERE k = ?`, key)
    else this.env.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, key, value)
  }

  private keyEpoch(): number {
    return Number(this.meta('key_epoch') ?? 0)
  }

  /** Nothing sealed with an earlier account key may be stored after a renewal. */
  private requireEpoch(epoch: number): void {
    if (epoch !== this.keyEpoch()) fail(ErrorCode.conflict)
  }

  private requireAccount(): string {
    const accountId = this.meta('account_id')
    if (!accountId) fail(ErrorCode.notFound)
    return accountId
  }

  private deviceCount(): number {
    return asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM devices`))?.n)
  }

  private useChallenge(hash: string): void {
    const now = this.env.clock.now()
    this.env.sql.exec(`DELETE FROM used_challenges WHERE expires_at < ?`, now)
    if (one(this.env.sql.exec(`SELECT 1 FROM used_challenges WHERE hash = ?`, hash))) {
      fail(ErrorCode.unauthorized)
    }
    this.env.sql.exec(
      `INSERT INTO used_challenges (hash, expires_at) VALUES (?, ?)`,
      hash,
      now + this.env.config.challengeTtlMs,
    )
  }

  private insertDevice(deviceId: string, label: string): void {
    const now = this.env.clock.now()
    this.env.sql.exec(
      `INSERT INTO devices (id, label, created_at, last_seen_day) VALUES (?, ?, ?, ?)`,
      deviceId,
      label,
      now,
      dayOf(now),
    )
  }

  private insertCredential(c: PasskeyCredential, deviceId: string, wrappedKey: string | null) {
    if (one(this.env.sql.exec(`SELECT 1 FROM credentials WHERE id = ?`, c.id))) {
      fail(ErrorCode.conflict)
    }
    this.env.sql.exec(
      `INSERT INTO credentials (id, device_id, public_key, counter, transports, wrapped_key) VALUES (?, ?, ?, ?, ?, ?)`,
      c.id,
      deviceId,
      c.publicKey,
      c.counter,
      JSON.stringify(c.transports),
      wrappedKey,
    )
  }

  private insertSession(input: NewSession): void {
    this.env.sql.exec(`DELETE FROM sessions WHERE expires_at < ?`, this.env.clock.now())
    this.env.sql.exec(
      `INSERT INTO sessions (id, device_id, credential_id, expires_at) VALUES (?, ?, ?, ?)`,
      input.sessionId,
      input.deviceId,
      input.credential.id,
      input.sessionExpiresAt,
    )
  }

  private putItem(id: string, version: number, data: string): number {
    const row = one(this.env.sql.exec(`SELECT version FROM keyring WHERE id = ?`, id))
    const current = row ? asNumber(row.version) : 0
    if (current !== version) fail(ErrorCode.conflict)
    if (!row) {
      const count = asNumber(one(this.env.sql.exec(`SELECT COUNT(*) AS n FROM keyring`))?.n)
      if (count >= LIMITS.keyringItems) fail(ErrorCode.limitReached)
    }
    this.env.sql.exec(
      `INSERT OR REPLACE INTO keyring (id, version, data) VALUES (?, ?, ?)`,
      id,
      current + 1,
      fromBase64Url(data),
    )
    return current + 1
  }

  // ---------- Account creation and sign-in ----------

  createAccount(
    input: NewSession & {
      accountId: string
      wrappedKey: string | null
      keyring: { id: string; data: string }[]
    },
  ): void {
    this.env.sql.transaction(() => {
      if (this.meta('account_id')) fail(ErrorCode.conflict)
      this.useChallenge(input.challengeHash)
      this.env.sql.exec(`INSERT INTO meta (k, v) VALUES ('account_id', ?)`, input.accountId)
      this.insertDevice(input.deviceId, input.deviceLabel)
      this.insertCredential(input.credential, input.deviceId, input.wrappedKey)
      this.insertSession(input)
      for (const item of input.keyring) this.putItem(item.id, 0, item.data)
    })
  }

  getCredential(input: { credentialId: string }): PasskeyCredential | null {
    const row = one(
      this.env.sql.exec(
        `SELECT id, public_key, counter, transports FROM credentials WHERE id = ?`,
        input.credentialId,
      ),
    )
    if (!row) return null
    return {
      id: asString(row.id),
      publicKey: asBytes(row.public_key),
      counter: asNumber(row.counter),
      transports: JSON.parse(asString(row.transports)) as string[],
    }
  }

  private wrappedKeyOf(credentialId: string): string | null {
    const row = one(
      this.env.sql.exec(`SELECT wrapped_key FROM credentials WHERE id = ?`, credentialId),
    )
    return row && typeof row.wrapped_key === 'string' ? row.wrapped_key : null
  }

  completeLogin(input: {
    credentialId: string
    newCounter: number
    challengeHash: string
    sessionId: string
    expiresAt: number
    deviceId?: string | undefined
    newDeviceId: string
  }): { deviceId: string; newDevice: boolean; wrappedKey: string | null; keyEpoch: number } {
    return this.env.sql.transaction(() => {
      this.requireAccount()
      const credential = this.getCredential({ credentialId: input.credentialId })
      if (!credential) fail(ErrorCode.unauthorized)
      this.useChallenge(input.challengeHash)
      this.env.sql.exec(
        `UPDATE credentials SET counter = ? WHERE id = ?`,
        input.newCounter,
        credential.id,
      )
      let deviceId = input.deviceId
      let newDevice = false
      if (!deviceId || !one(this.env.sql.exec(`SELECT 1 FROM devices WHERE id = ?`, deviceId))) {
        if (this.deviceCount() >= LIMITS.devicesPerAccount) fail(ErrorCode.limitReached)
        deviceId = input.newDeviceId
        newDevice = true
        this.insertDevice(deviceId, '')
      }
      this.insertSession({
        credential,
        deviceId,
        deviceLabel: '',
        sessionId: input.sessionId,
        sessionExpiresAt: input.expiresAt,
        challengeHash: input.challengeHash,
      })
      if (newDevice) this.deliver({ event: { v: 2, type: 'account_changed' } })
      return {
        deviceId,
        newDevice,
        wrappedKey: this.wrappedKeyOf(credential.id),
        keyEpoch: this.keyEpoch(),
      }
    })
  }

  /** Called for every authenticated request: checks the session and the per-account rate limit. */
  authorize(input: { sessionId: string; deviceId: string; cost?: number }): {
    credentialId: string
  } {
    const now = this.env.clock.now()
    const row = one(
      this.env.sql.exec(
        `SELECT device_id, credential_id, expires_at FROM sessions WHERE id = ?`,
        input.sessionId,
      ),
    )
    if (!row || asString(row.device_id) !== input.deviceId || asNumber(row.expires_at) < now) {
      fail(ErrorCode.unauthorized)
    }
    if (!this.limits.take('account', now, input.cost ?? 1)) fail(ErrorCode.rateLimited)
    this.env.sql.exec(
      `UPDATE devices SET last_seen_day = ? WHERE id = ? AND last_seen_day < ?`,
      dayOf(now),
      input.deviceId,
      dayOf(now),
    )
    return { credentialId: asString(row.credential_id) }
  }

  logout(input: { sessionId: string }): void {
    this.env.sql.exec(`DELETE FROM sessions WHERE id = ?`, input.sessionId)
  }

  // ---------- Account and devices ----------

  account(input: { deviceId: string; credentialId: string }): Omit<AccountResponse, 'pushKey'> {
    const accountId = this.requireAccount()
    const devices: DeviceInfo[] = this.env.sql
      .exec(`SELECT id, label, created_at, last_seen_day FROM devices ORDER BY created_at`)
      .map((r) => ({
        id: asString(r.id),
        label: asString(r.label),
        createdAt: asNumber(r.created_at),
        lastSeenDay: asNumber(r.last_seen_day),
      }))
    const own = one(
      this.env.sql.exec(`SELECT data FROM device_keys WHERE device_id = ?`, input.deviceId),
    )
    return {
      accountId,
      deviceId: input.deviceId,
      devices,
      keyEpoch: this.keyEpoch(),
      keyStale: this.meta('key_stale') !== undefined,
      wrappedKey: this.wrappedKeyOf(input.credentialId),
      deviceKey: own ? asString(own.data) : null,
      recoveryKey: this.meta('recovery_key') ?? null,
      passkeys: this.env.sql
        .exec(`SELECT id FROM credentials WHERE wrapped_key IS NOT NULL`)
        .map((r) => asString(r.id)),
    }
  }

  setDeviceLabel(input: { deviceId: string; label: string }): void {
    this.requireAccount()
    this.env.sql.exec(`UPDATE devices SET label = ? WHERE id = ?`, input.label, input.deviceId)
    this.deliver({ event: { v: 2, type: 'account_changed' } })
  }

  // ---------- Account key ----------

  /** Stores the account key sealed for this passkey, this device or a recovery code. */
  setUnlock(input: {
    kind: UnlockKind
    credentialId: string
    deviceId: string
    epoch: number
    data: string
    item: { id: string; version: number; data: string }
  }): { version: number } {
    this.requireAccount()
    const version = this.env.sql.transaction(() => {
      this.requireEpoch(input.epoch)
      if (input.kind === 'recovery') this.setMeta('recovery_key', input.data)
      else if (input.kind === 'device') this.setDeviceKey(input.deviceId, input.data)
      else this.setWrappedKey(input.credentialId, input.data)
      return this.putItem(input.item.id, input.item.version, input.item.data)
    })
    this.deliver({ event: { v: 2, type: 'keyring_changed', id: input.item.id } })
    this.deliver({ event: { v: 2, type: 'account_changed' } })
    return { version }
  }

  private setWrappedKey(credentialId: string, data: string): void {
    this.env.sql.exec(`UPDATE credentials SET wrapped_key = ? WHERE id = ?`, data, credentialId)
  }

  private setDeviceKey(deviceId: string, data: string): void {
    this.env.sql.exec(
      `INSERT OR REPLACE INTO device_keys (device_id, data) SELECT id, ? FROM devices WHERE id = ?`,
      data,
      deviceId,
    )
  }

  removeRecovery(): void {
    this.requireAccount()
    this.setMeta('recovery_key', null)
    this.deliver({ event: { v: 2, type: 'account_changed' } })
  }

  /**
   * Replaces everything sealed with the account key in one step, so it never exists in a mix of
   * old and new. Whatever the request leaves out ends here: copies for removed devices, links
   * that hand over the old key and keyring items nobody can open.
   */
  renewKey(input: RenewKeyRequest): { epoch: number } {
    this.requireAccount()
    const epoch = this.env.sql.transaction(() => {
      this.requireEpoch(input.epoch)
      const seen = new Map(input.seen.map((s) => [s.id, s.version]))
      const stored = this.env.sql.exec(`SELECT id, version FROM keyring`)
      if (
        stored.length !== seen.size ||
        stored.some((r) => seen.get(asString(r.id)) !== asNumber(r.version))
      ) {
        fail(ErrorCode.conflict)
      }
      this.env.sql.exec(`DELETE FROM keyring`)
      for (const item of input.items) this.putItem(item.id, 0, item.data)
      for (const { id, label } of input.labels) {
        this.env.sql.exec(`UPDATE devices SET label = ? WHERE id = ?`, label, id)
      }
      this.env.sql.exec(`DELETE FROM device_keys`)
      for (const { id, data } of input.devices) this.setDeviceKey(id, data)
      this.env.sql.exec(`UPDATE credentials SET wrapped_key = NULL`)
      for (const { id, data } of input.passkeys) this.setWrappedKey(id, data)
      // A code that was removed in the meantime must not come back.
      if (this.meta('recovery_key') !== undefined) this.setMeta('recovery_key', input.recovery)
      this.env.sql.exec(`DELETE FROM links`)
      this.setMeta('key_stale', null)
      this.setMeta('key_epoch', String(input.epoch + 1))
      return input.epoch + 1
    })
    this.deliver({ event: { v: 2, type: 'account_changed' } })
    return { epoch }
  }

  // ---------- Devices ----------

  /**
   * Signs a device out everywhere. Passkeys created on that device are deleted too, unless
   * another device signs in with them (a synced passkey) or no other device would remain. The
   * device may have kept the account key, so one of the others has to renew it.
   */
  removeDevice(input: { deviceId: string }): void {
    this.requireAccount()
    if (!one(this.env.sql.exec(`SELECT 1 FROM devices WHERE id = ?`, input.deviceId))) {
      fail(ErrorCode.notFound)
    }
    this.env.sql.transaction(() => {
      this.env.sql.exec(`DELETE FROM devices WHERE id = ?`, input.deviceId)
      this.env.sql.exec(`DELETE FROM sessions WHERE device_id = ?`, input.deviceId)
      this.env.sql.exec(`DELETE FROM device_keys WHERE device_id = ?`, input.deviceId)
      this.setMeta('key_stale', '1')
      if (this.deviceCount() > 0) {
        this.env.sql.exec(
          `DELETE FROM credentials WHERE device_id = ? AND id NOT IN (SELECT credential_id FROM sessions)`,
          input.deviceId,
        )
      }
    })
    this.env.sockets.send({ v: 2, type: 'session_revoked' }, (a) => a.device === input.deviceId)
    this.env.sockets.close((a) => a.device === input.deviceId, 4001, 'revoked')
    this.deliver({ event: { v: 2, type: 'account_changed' } })
  }

  /** Deletes everything this account has on the server. Clients leave their spaces first. */
  async deleteAccount(): Promise<void> {
    this.requireAccount()
    this.env.sockets.send({ v: 2, type: 'session_revoked' })
    this.env.sockets.close(() => true, 4001, 'deleted')
    await this.env.sql.deleteAll()
  }

  // ---------- Keyring ----------

  keyring(): { epoch: number; items: KeyringItem[] } {
    this.requireAccount()
    return {
      epoch: this.keyEpoch(),
      items: this.env.sql.exec(`SELECT id, version, data FROM keyring ORDER BY id`).map((r) => ({
        id: asString(r.id),
        version: asNumber(r.version),
        data: toBase64Url(asBytes(r.data)),
      })),
    }
  }

  /** Writes an item if nobody changed it since `version`, so concurrent devices cannot clobber it. */
  putKeyringItem(input: { id: string; epoch: number; version: number; data: string }): {
    version: number
  } {
    this.requireAccount()
    this.requireEpoch(input.epoch)
    const version = this.env.sql.transaction(() =>
      this.putItem(input.id, input.version, input.data),
    )
    this.deliver({ event: { v: 2, type: 'keyring_changed', id: input.id } })
    return { version }
  }

  deleteKeyringItem(input: { id: string; epoch: number }): void {
    this.requireAccount()
    this.requireEpoch(input.epoch)
    this.env.sql.exec(`DELETE FROM keyring WHERE id = ?`, input.id)
    this.deliver({ event: { v: 2, type: 'keyring_changed', id: input.id } })
  }

  // ---------- Links ----------

  createLink(input: { linkId: string; epoch: number; proofHash: string; transfer: string }): {
    expiresAt: number
  } {
    this.requireAccount()
    this.requireEpoch(input.epoch)
    const now = this.env.clock.now()
    this.env.sql.exec(`DELETE FROM links WHERE expires_at < ?`, now)
    const expiresAt = now + this.env.config.linkTtlMs
    this.env.sql.exec(
      `INSERT INTO links (id, proof_hash, transfer, expires_at) VALUES (?, ?, ?, ?)`,
      input.linkId,
      input.proofHash,
      input.transfer,
      expiresAt,
    )
    return { expiresAt }
  }

  private openLink(linkId: string, proofHash: string): string {
    const row = one(
      this.env.sql.exec(`SELECT proof_hash, transfer, expires_at FROM links WHERE id = ?`, linkId),
    )
    if (!row || asString(row.proof_hash) !== proofHash) fail(ErrorCode.notFound)
    if (asNumber(row.expires_at) < this.env.clock.now()) fail(ErrorCode.expired)
    return asString(row.transfer)
  }

  /** Checks a link before the new device creates its passkey. */
  checkLink(input: { linkId: string; proofHash: string }): void {
    this.requireAccount()
    this.openLink(input.linkId, input.proofHash)
    if (this.deviceCount() >= LIMITS.devicesPerAccount) fail(ErrorCode.limitReached)
  }

  /** A new device with its own passkey joins through a link and receives the sealed account key. */
  addLinkedDevice(input: NewSession & { linkId: string; proofHash: string }): {
    transfer: string
    keyEpoch: number
  } {
    const transfer = this.env.sql.transaction(() => {
      this.checkLink(input)
      const transfer = this.openLink(input.linkId, input.proofHash)
      this.useChallenge(input.challengeHash)
      this.env.sql.exec(`DELETE FROM links WHERE id = ?`, input.linkId)
      this.insertDevice(input.deviceId, input.deviceLabel)
      this.insertCredential(input.credential, input.deviceId, null)
      this.insertSession(input)
      return transfer
    })
    this.deliver({ event: { v: 2, type: 'account_changed' } })
    return { transfer, keyEpoch: this.keyEpoch() }
  }

  /** A signed-in device that lacks the account key fetches it through a link. */
  claimLink(input: { linkId: string; proofHash: string }): {
    transfer: string
    keyEpoch: number
  } {
    this.requireAccount()
    const transfer = this.openLink(input.linkId, input.proofHash)
    this.env.sql.exec(`DELETE FROM links WHERE id = ?`, input.linkId)
    return { transfer, keyEpoch: this.keyEpoch() }
  }

  // ---------- Space tickets ----------

  /** Counts tickets per day. The ticket itself does not say which space it is for. */
  takeSpaceTicket(): void {
    this.requireAccount()
    const day = dayOf(this.env.clock.now())
    const row = one(this.env.sql.exec(`SELECT n FROM tickets WHERE day = ?`, day))
    const n = row ? asNumber(row.n) : 0
    if (n >= LIMITS.spacesPerAccountPerDay) fail(ErrorCode.limitReached)
    this.env.sql.exec(`DELETE FROM tickets WHERE day < ?`, day)
    this.env.sql.exec(`INSERT OR REPLACE INTO tickets (day, n) VALUES (?, ?)`, day, n + 1)
  }

  // ---------- Realtime ----------

  deliver(input: { event: AccountEvent; deviceId?: string }): void {
    const filter = input.deviceId ? (a: SocketAttachment) => a.device === input.deviceId : undefined
    this.env.sockets.send(input.event, filter)
  }

  socketMessage(attachment: SocketAttachment, _data: string): void {
    if (!this.limits.take(`ws:${attachment.connId}`, this.env.clock.now())) {
      this.env.sockets.close((a) => a.connId === attachment.connId, 4008, 'rate limited')
    }
  }
}
