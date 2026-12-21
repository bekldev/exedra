import {
  type FileRef,
  type AccountEvent,
  type AccountResponse,
  DEFAULT_CIPHERSUITE,
  type DmInvite,
  type InvitePreview,
  type KeyringSpace,
  type LinkCreated,
  type SpaceKind,
  type UnlockKind,
  fromBase64Url,
  randomId,
} from '@exedra/protocol'
import {
  type SafetyCode,
  buildLinkUrl,
  createAccountKey,
  createLinkSecret,
  createSpaceGroup,
  createSpaceKey,
  hashSecret,
  inviteParts,
  inviteProofKey,
  isLegacyCopy,
  joinProof,
  linkControlCode,
  linkProof,
  openInvitePreview,
  randomKey,
  recoverySecret,
  sealAccountKey,
  sealChannelName,
  sealLinkTransfer,
  sealMailbox,
  sealProfile,
  sealSpaceName,
  spaceTicketCommitment,
  unlockKeys,
} from '@exedra/crypto'
import { watchActivity } from './activity.ts'
import { api, isApiError, spaceRequest } from './api.ts'
import type { SecureStore } from './db.ts'
import { FileCache, type PreparedFile, prepareFile } from './attachments.ts'
import { deviceLabel } from './device.ts'
import { Keyring } from './keyring.ts'
import { NotReadyError, SpaceClient, type SpaceHost, prepareMembership } from './space.ts'
import { PushClient, closeNotifications } from './push.ts'
import { SearchIndex } from './search.ts'
import { TYPING_EVERY_MS } from './presence.ts'
import { SocketManager } from './socket.ts'
import {
  type ChatMessage,
  type MessageDraft,
  type MessageRef,
  SHARE_NOTHING,
  type Share,
  navigate,
  store,
} from './store.ts'
import {
  type AccountSecrets,
  RECOVERY,
  deviceName,
  openDeviceCopy,
  prepareRenewal,
} from './unlock.ts'

/** How long a new keyring slot may point at a membership the server does not know yet. */
const JOIN_GRACE_MS = 10 * 60_000
const RETRY_MS = 5_000
/** The device that removed another renews the account key itself; the others give it time. */
const RENEW_DELAY_MS = 5_000
const RENEW_ATTEMPTS = 5

/** A way to unlock that was just used, whose copy of the account key may need an update. */
export interface UsedUnlock {
  kind: UnlockKind
  name: string
  secret: Uint8Array
}

export interface EngineHooks {
  /** Keeps a renewed account key on this device. */
  saveKey: (accountKey: Uint8Array, epoch: number) => Promise<void>
  /** The account key was renewed, and this device cannot open the new one. */
  locked: () => Promise<void>
}

/**
 * Client side of Exedra: holds the account key, the keyring and one SpaceClient per space. All
 * plaintext stays in this browser.
 */
export class Engine implements SpaceHost {
  readonly db: SecureStore
  readonly keyring: Keyring
  readonly accountId: string
  readonly deviceId: string
  readonly push: PushClient
  readonly search: SearchIndex
  private accountKey: Uint8Array
  private readonly deviceSecret: Uint8Array
  private readonly hooks: EngineHooks
  private renewal: Promise<void> | null = null
  private readonly files = new FileCache()
  private renewTimer: ReturnType<typeof setTimeout> | null = null
  private readonly clients = new Map<string, SpaceClient>()
  private readonly epochListeners = new Set<(spaceId: string) => void>()
  private readonly mailboxRunning = new Set<string>()
  /** Spaces this device is creating or joining right now; their keyring slot exists before the server knows them. */
  private readonly joining = new Set<string>()
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  private sockets: SocketManager | null = null
  private active: { spaceId: string; channelId: string } | null = null
  private keyringReload: Promise<void> | null = null
  /** When this device last said that the person is typing, by channel. */
  private readonly typingSent = new Map<string, number>()
  private wasOffline = false
  private stopWatching: (() => void) | null = null
  private stopped = false

  private constructor(
    db: SecureStore,
    secrets: AccountSecrets,
    account: AccountResponse,
    hooks: EngineHooks,
  ) {
    this.db = db
    this.accountKey = secrets.accountKey
    this.deviceSecret = secrets.deviceSecret
    this.hooks = hooks
    this.keyring = new Keyring(secrets.accountKey, secrets.keyEpoch, async () =>
      this.adoptKey(await api.get<AccountResponse>('')),
    )
    this.accountId = account.accountId
    this.deviceId = account.deviceId
    this.search = new SearchIndex(
      db,
      (spaceId, channelId) => this.clients.get(spaceId)?.indexSource(channelId) ?? null,
    )
    this.push = new PushClient(account.pushKey, () => this.updatePush())
  }

  static async start(
    db: SecureStore,
    secrets: AccountSecrets,
    account: AccountResponse,
    hooks: EngineHooks,
    used: UsedUnlock[],
  ): Promise<Engine> {
    const engine = new Engine(db, secrets, account, hooks)
    const { keyring } = engine
    await keyring.reload()
    try {
      keyring.getRoot()
    } catch {
      // Every account gets a root item at sign-up; recreate it if it was lost.
      await keyring.updateRoot(() => ({
        v: 2,
        t: 'root',
        displayName: 'Exedra',
        seed: randomKey(),
        verified: {},
      }))
    }
    store.set({ verified: keyring.getRoot().verified })
    await engine.refreshAccount(account)
    for (const item of keyring.listSpaces()) await engine.addClient(item.spaceId)
    keyring.onChange(() => void engine.onKeyringChange())
    engine.connect()
    void engine.push.start()
    void engine.prepareDevice(account, used).catch(() => undefined)
    void engine.syncAll()
    return engine
  }

  stop(): void {
    this.stopped = true
    this.stopWatching?.()
    if (this.renewTimer) clearTimeout(this.renewTimer)
    for (const timer of this.retries.values()) clearTimeout(timer)
    this.retries.clear()
    this.sockets?.close()
    for (const c of this.clients.values()) c.stop()
  }

  // ---------- SpaceHost ----------

  seed(): string {
    return this.keyring.getRoot().seed
  }

  displayName(): string {
    return this.keyring.getRoot().displayName
  }

  activeChannel(): string | null {
    return this.active?.channelId ?? null
  }

  removed(spaceId: string): void {
    void this.forgetSpace(spaceId, true)
  }

  epochChanged(spaceId: string): void {
    this.epochListeners.forEach((l) => l(spaceId))
  }

  changed(spaceId: string, channelId?: string): void {
    if (channelId) this.search.changed(spaceId, channelId)
    else void this.updateSearch(spaceId, false).catch(() => undefined)
  }

  /** Drops the search indexes of deleted channels and, if asked, updates the others. */
  private async updateSearch(spaceId: string, refresh: boolean): Promise<void> {
    const snapshot = this.clients.get(spaceId)?.snapshot
    if (!snapshot || this.stopped) return
    const ids = snapshot.channels.map((c) => c.id)
    await (refresh ? this.search.refresh(spaceId, ids) : this.search.prune(spaceId, ids))
  }

  mailbox(spaceId: string): void {
    void this.processMailbox(spaceId)
  }

  // ---------- Account ----------

  async refreshAccount(account?: AccountResponse): Promise<AccountResponse> {
    const acc = account ?? (await api.get<AccountResponse>(''))
    if (acc.keyEpoch > this.keyring.epoch) {
      await this.adoptKey(acc)
      await this.reloadKeyring()
    }
    if (acc.keyStale) this.renewSoon()
    const devices = []
    for (const d of acc.devices) {
      const label = d.label ? await this.keyring.keys.openLabel(d.label).catch(() => '') : ''
      devices.push({
        id: d.id,
        label,
        createdAt: d.createdAt,
        lastSeenDay: d.lastSeenDay,
        current: d.id === acc.deviceId,
      })
    }
    store.set({
      account: {
        accountId: acc.accountId,
        deviceId: acc.deviceId,
        displayName: this.displayName(),
        devices,
        passkeyUnlock: acc.wrappedKey !== null,
        recoveryCode: acc.recoveryKey !== null,
      },
    })
    return acc
  }

  async setDisplayName(name: string): Promise<void> {
    await this.keyring.updateRoot((root) => ({ ...root, displayName: name }))
    store.set((s) => ({ account: s.account ? { ...s.account, displayName: name } : null }))
    for (const client of this.clients.values()) {
      await client.setProfile(name).catch(() => undefined)
      void client.refresh().catch(() => undefined)
    }
  }

  /**
   * Removes a device, renews the account key and locks the device out of every space. When this
   * device removes itself, the others do the rest.
   */
  async removeDevice(deviceId: string): Promise<void> {
    await api.del(`/devices/${deviceId}`)
    if (deviceId !== this.deviceId) await this.renewAndLockOut()
  }

  /** Creates a one-time link that hands the account key to a new device. */
  async createLink(): Promise<{ url: string; code: string; expiresAt: number }> {
    const secret = createLinkSecret()
    const create = async () =>
      api.post<LinkCreated>('/links', {
        epoch: this.keyring.epoch,
        proofHash: hashSecret(linkProof(secret)),
        transfer: await sealLinkTransfer(secret, this.accountId, this.accountKey),
      })
    const res = await create().catch(async (err: unknown) => {
      if (!isApiError(err, 'conflict')) throw err
      await this.reloadKeyring()
      return create()
    })
    const url = buildLinkUrl(location.origin, {
      accountId: this.accountId,
      linkId: res.linkId,
      secret,
    })
    return { url, code: linkControlCode(secret), expiresAt: res.expiresAt }
  }

  /** Makes this recovery code the only valid one. The server receives only the sealed key. */
  async setRecoveryCode(code: string): Promise<void> {
    await this.putUnlock({ kind: 'recovery', name: RECOVERY, secret: recoverySecret(code) })
    store.set((s) =>
      s.notice === 'notice.noPrf' || s.notice === 'notice.unlockLost' ? { notice: null } : {},
    )
    await this.refreshAccount()
  }

  async removeRecoveryCode(): Promise<void> {
    await api.del('/unlock/recovery')
    await this.keyring.removeUnlock(RECOVERY).catch(() => undefined)
    await this.refreshAccount()
  }

  /** Whether removing this device also ends the recovery code, because it may have kept it. */
  endsRecoveryCode(deviceId: string): boolean {
    if (!store.get().account?.recoveryCode) return false
    const by = this.keyring.getUnlock(RECOVERY)?.by
    return !by || by === deviceId
  }

  // ---------- Account key ----------

  /** Makes sure that this device, and whatever just unlocked it, also opens the next key. */
  private async prepareDevice(account: AccountResponse, used: UsedUnlock[]): Promise<void> {
    if (!account.devices.find((d) => d.id === this.deviceId)?.label) {
      const label = await this.keyring.keys.sealLabel(deviceLabel())
      await api.put('/device-label', { label }).catch(() => undefined)
    }
    const copies = {
      device: account.deviceKey,
      passkey: account.wrappedKey,
      recovery: account.recoveryKey,
    }
    for (const unlock of [this.ownUnlock(), ...used]) {
      const copy = copies[unlock.kind]
      const known = this.keyring.getUnlock(unlock.name)
      const { pub } = await unlockKeys(unlock.secret)
      if (copy && !isLegacyCopy(copy) && known?.pub === pub) continue
      await this.putUnlock(unlock)
    }
  }

  private ownUnlock(): UsedUnlock {
    return { kind: 'device', name: deviceName(this.deviceId), secret: this.deviceSecret }
  }

  private async putUnlock({ kind, name, secret }: UsedUnlock): Promise<void> {
    const keys = await unlockKeys(secret)
    await this.keyring.putUnlock(
      kind,
      { v: 2, t: 'unlock', name, ...keys, by: this.deviceId },
      (epoch) => sealAccountKey(keys, { name, epoch }, this.accountKey),
    )
  }

  private async useKey(accountKey: Uint8Array, epoch: number): Promise<void> {
    await this.hooks.saveKey(accountKey, epoch)
    this.accountKey = accountKey
    this.keyring.setKey(accountKey, epoch)
  }

  /** Takes over a key that another device renewed. An older one than ours is never accepted. */
  private async adoptKey(account: AccountResponse): Promise<void> {
    if (account.keyEpoch === this.keyring.epoch) return
    const key =
      account.keyEpoch > this.keyring.epoch
        ? await openDeviceCopy(account, this.deviceSecret)
        : null
    if (!key) {
      await this.hooks.locked()
      throw new Error('locked')
    }
    await this.useKey(key, account.keyEpoch)
  }

  private renewSoon(): void {
    if (this.renewTimer || this.renewal || this.stopped) return
    this.renewTimer = setTimeout(
      () => {
        this.renewTimer = null
        if (!this.stopped) void this.renewAndLockOut().catch(() => this.renewSoon())
      },
      RENEW_DELAY_MS * (1 + Math.random()),
    )
  }

  /** Gives the account a new key if a device was removed since the last one. */
  private renewKey(): Promise<void> {
    this.renewal ??= this.renew().finally(() => {
      this.renewal = null
    })
    return this.renewal
  }

  private async renew(): Promise<void> {
    for (let attempt = 0; attempt < RENEW_ATTEMPTS; attempt++) {
      const account = await api.get<AccountResponse>('')
      await this.adoptKey(account)
      if (!account.keyStale) return
      // If the answer to the renewal gets lost, this device opens the new key like the others.
      const own = this.ownUnlock()
      if (!this.keyring.getUnlock(own.name)) await this.putUnlock(own)
      await this.keyring.reload()
      const next = createAccountKey()
      const { request, lostUnlock } = await prepareRenewal(this.keyring, account, next)
      try {
        await api.post('/renew-key', request)
      } catch (err) {
        if (!isApiError(err, 'conflict')) throw err
        continue
      }
      await this.useKey(next, account.keyEpoch + 1)
      await this.keyring.reload()
      if (lostUnlock) store.set({ notice: 'notice.unlockLost' })
      return
    }
    throw new Error('keyring busy')
  }

  /**
   * The account key comes first: the new member secrets and space keys must never be stored
   * under a key that the removed device knows.
   */
  private async renewAndLockOut(): Promise<void> {
    await this.renewKey()
    const account = await this.refreshAccount()
    for (const client of [...this.clients.values()]) {
      try {
        await client.refresh()
        await this.lockOut(client, account)
      } catch {
        // The space may be gone; the next sync sorts it out.
      }
    }
  }

  /** Removes this account's former devices from a space. Runs with every sync, so none is missed. */
  private async lockOut(client: SpaceClient, account?: AccountResponse): Promise<void> {
    const strangers = (devices: { id: string }[]) => client.strangers(devices.map((d) => d.id))
    if (strangers(account?.devices ?? store.get().account?.devices ?? []).length === 0) return
    // A device that was linked a moment ago is only missing from an outdated list.
    const current = account ?? (await this.refreshAccount())
    const gone = strangers(current.devices)
    if (gone.length === 0) return
    if (current.keyStale) await this.renewKey()
    await client.rotateSecret()
    for (const mdid of gone) await client.removeDevice(mdid)
    void client.sync().catch(() => undefined)
  }

  async deleteAccount(): Promise<void> {
    for (const client of this.clients.values()) {
      await client.call('POST', '/leave').catch(() => undefined)
    }
    await api.del('')
    await this.wipeLocal()
  }

  async wipeLocal(): Promise<void> {
    this.stop()
    await this.db.wipe()
  }

  // ---------- Keyring and spaces ----------

  private async addClient(spaceId: string, prepared?: SpaceClient): Promise<SpaceClient> {
    const existing = this.clients.get(spaceId)
    if (existing) return existing
    const client = prepared ?? new SpaceClient(this, spaceId)
    this.clients.set(spaceId, client)
    if (!prepared) await client.start()
    store.set((s) => ({ status: { ...s.status, [spaceId]: s.status[spaceId] ?? 'syncing' } }))
    this.sockets?.setSpaces([...this.clients.keys()])
    return client
  }

  space(spaceId: string): SpaceClient | null {
    return this.clients.get(spaceId) ?? null
  }

  private async onKeyringChange(): Promise<void> {
    if (this.stopped) return
    const wanted = new Set(this.keyring.listSpaces().map((s) => s.spaceId))
    for (const id of wanted) {
      if (!this.clients.has(id) && !this.joining.has(id)) {
        const client = await this.addClient(id)
        void this.syncSpace(client)
      }
    }
    for (const id of [...this.clients.keys()]) if (!wanted.has(id)) void this.forgetSpace(id, false)
    this.applyShare()
    const root = this.keyring.getRoot()
    store.set((s) => ({
      verified: root.verified,
      account: s.account ? { ...s.account, displayName: root.displayName } : null,
    }))
    for (const client of this.clients.values()) {
      void client.publish()
      void client.redecryptPending()
    }
  }

  private reloadKeyring(): Promise<void> {
    this.keyringReload ??= this.keyring.reload().finally(() => {
      this.keyringReload = null
    })
    return this.keyringReload
  }

  private async syncSpace(client: SpaceClient): Promise<void> {
    try {
      await client.sync()
      await this.lockOut(client).catch(() => undefined)
      await client.updatePush(this.push.keys).catch(() => undefined)
      await this.processMailbox(client.spaceId)
      void this.updateSearch(client.spaceId, true).catch(() => undefined)
    } catch (err) {
      if (isApiError(err, 'not_found')) {
        await this.handleMissing(client)
      } else if (
        isApiError(err, 'unauthorized') ||
        (err as { code?: string }).code === 'unauthorized'
      ) {
        await this.checkMembership(client)
      } else {
        store.set((s) => ({ status: { ...s.status, [client.spaceId]: 'error' } }))
      }
    }
  }

  /** After a failed sign-in: the keyring may hold a newer secret, or the member was removed. */
  private async checkMembership(client: SpaceClient): Promise<void> {
    const before = client.item.secrets.join()
    await this.reloadKeyring()
    const item = this.keyring.getSpace(client.spaceId)
    if (!item) return
    if (item.secrets.join() !== before) {
      void this.syncSpace(client)
      return
    }
    await this.handleMissing(client)
  }

  /**
   * The server does not know this membership. A slot saved a moment ago may belong to a join
   * that is still running on this or another device, so it is retried for a while before it
   * is forgotten.
   */
  private async handleMissing(client: SpaceClient): Promise<void> {
    const item = this.keyring.getSpace(client.spaceId)
    if (item && Date.now() - item.joinedAt < JOIN_GRACE_MS) {
      this.retryLater(client)
      return
    }
    await this.forgetSpace(client.spaceId, true)
  }

  private retryLater(client: SpaceClient): void {
    const id = client.spaceId
    if (this.retries.has(id)) return
    store.set((s) => ({ status: { ...s.status, [id]: 'syncing' } }))
    this.retries.set(
      id,
      setTimeout(() => {
        this.retries.delete(id)
        if (!this.stopped && this.clients.get(id) === client) void this.syncSpace(client)
      }, RETRY_MS),
    )
  }

  async syncAll(): Promise<void> {
    for (const client of [...this.clients.values()]) {
      if (this.stopped) return
      await this.syncSpace(client)
    }
  }

  /** Forgets a space on this device and, if asked, in the keyring for all devices. */
  private async forgetSpace(spaceId: string, fromKeyring: boolean): Promise<void> {
    const client = this.clients.get(spaceId)
    client?.stop()
    this.clients.delete(spaceId)
    clearTimeout(this.retries.get(spaceId))
    this.retries.delete(spaceId)
    this.sockets?.setSpaces([...this.clients.keys()])
    if (fromKeyring) await this.keyring.updateSpace(spaceId, () => null).catch(() => undefined)
    await this.db.delete(`group:${spaceId}`)
    await this.db.delete(`push:${spaceId}`)
    await this.search.forget(spaceId)
    await this.db.deletePrefix(`kp:${spaceId}:`)
    await this.db.deletePrefix(`kplr:${spaceId}:`)
    const route = store.get().route
    store.set((s) => {
      const view = s.spaces[spaceId]
      const channels = new Set(view?.channels.map((c) => c.id) ?? [])
      const without = <T>(r: Record<string, T>, keys: Set<string>) =>
        Object.fromEntries(Object.entries(r).filter(([k]) => !keys.has(k)))
      return {
        spaces: without(s.spaces, new Set([spaceId])),
        status: without(s.status, new Set([spaceId])),
        messages: without(s.messages, channels),
        unread: without(s.unread, channels),
        mentioned: without(s.mentioned, channels),
        quoted: without(s.quoted, channels),
        detached: without(s.detached, channels),
        typing: without(s.typing, channels),
        presence: without(s.presence, new Set([spaceId])),
        search: s.search?.spaceId === spaceId ? null : s.search,
      }
    })
    if ((route.name === 'guild' || route.name === 'dm') && route.spaceId === spaceId) {
      navigate({ name: 'home' })
    }
  }

  // ---------- Realtime ----------

  private connect(): void {
    this.sockets = new SocketManager(
      (event) => void this.onAccountEvent(event).catch(() => undefined),
      (online) => {
        store.set({ online })
        if (online && this.wasOffline) void this.syncAll()
        this.wasOffline = !online
      },
      {
        token: async (spaceId) => {
          const client = this.clients.get(spaceId)
          if (!client) return null
          try {
            return await client.getToken()
          } catch (err) {
            if (isApiError(err, 'not_found')) void this.handleMissing(client)
            throw err
          }
        },
        onEvent: (spaceId, event) => {
          void this.clients
            .get(spaceId)
            ?.onEvent(event)
            .catch(() => undefined)
        },
        onClosed: (spaceId) => {
          const client = this.clients.get(spaceId)
          if (client) void this.syncSpace(client)
        },
        onState: (spaceId, open) => {
          // Without a connection nobody's status is known.
          if (!open && store.get().presence[spaceId]) {
            store.set((s) => ({
              presence: Object.fromEntries(
                Object.entries(s.presence).filter(([id]) => id !== spaceId),
              ),
            }))
          }
        },
      },
    )
    this.applyShare()
    this.sockets.setSpaces([...this.clients.keys()])
    this.stopWatching = watchActivity((active) => {
      this.sockets?.setActive(active)
      if (active) this.clearNotifications()
    })
  }

  /** What the person sees in the app needs no notification any more. */
  private clearNotifications(): void {
    void closeNotifications().catch(() => undefined)
    if (this.active) void closeNotifications(this.active.channelId).catch(() => undefined)
  }

  private updatePush(): void {
    for (const client of this.clients.values()) {
      void client.updatePush(this.push.keys).catch(() => undefined)
    }
  }

  // ---------- Online status and typing ----------

  /** Lets the other members see when this person is online or typing, on all their devices. */
  async setShare(change: Partial<Share>): Promise<void> {
    await this.keyring.updateRoot((root) => ({
      ...root,
      share: { ...SHARE_NOTHING, ...root.share, ...change },
    }))
    this.applyShare()
  }

  private applyShare(): void {
    const share = this.keyring.getRoot().share ?? SHARE_NOTHING
    const before = store.get().share
    if (before.online === share.online && before.typing === share.typing) return
    store.set({
      share,
      ...(share.online ? {} : { presence: {} }),
      ...(share.typing ? {} : { typing: {} }),
    })
    this.sockets?.setShare(share)
  }

  /** Called while the person types; tells the others now and then. */
  typing(spaceId: string, channelId: string): void {
    if (!store.get().share.typing) return
    const now = Date.now()
    if (now - (this.typingSent.get(channelId) ?? 0) < TYPING_EVERY_MS) return
    this.typingSent.set(channelId, now)
    const sealed = this.clients.get(spaceId)?.sealTyping(channelId)
    sealed
      ?.then((data) => this.sockets?.send(spaceId, { v: 2, type: 'typing', data }))
      .catch(() => undefined)
  }

  /** After a message, the next key press counts as typing again right away. */
  stoppedTyping(channelId: string): void {
    this.typingSent.delete(channelId)
  }

  setMuted(spaceId: string, channelId: string, muted: boolean): Promise<void> {
    return this.require(spaceId).setMuted(channelId, muted)
  }

  private async onAccountEvent(event: AccountEvent): Promise<void> {
    switch (event.type) {
      case 'account_changed':
        await this.refreshAccount()
        break
      case 'keyring_changed':
        await this.reloadKeyring()
        break
      case 'session_revoked':
        location.reload()
        break
      case 'hello':
        break
    }
  }

  setActiveChannel(spaceId: string | null, channelId: string | null): void {
    this.active = spaceId && channelId ? { spaceId, channelId } : null
    if (!spaceId || !channelId) return
    store.set((s) => ({
      unread: { ...s.unread, [channelId]: 0 },
      mentioned: { ...s.mentioned, [channelId]: false },
    }))
    this.clearNotifications()
    // The way to a certain message loads the history around it instead.
    if (store.get().jump?.channelId === channelId) return
    const client = this.clients.get(spaceId)
    if (client) void client.loadLatest(channelId).catch(() => undefined)
  }

  onEpochChange(listener: (spaceId: string) => void): () => void {
    this.epochListeners.add(listener)
    return () => this.epochListeners.delete(listener)
  }

  private require(spaceId: string): SpaceClient {
    const client = this.clients.get(spaceId)
    if (!client) throw new NotReadyError()
    return client
  }

  /** Sends a message. Files are read, encrypted and stored first. */
  async sendMessage(
    spaceId: string,
    channelId: string,
    text: MessageDraft,
    files: File[] = [],
    onProgress: (share: number) => void = () => undefined,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<void> {
    const client = this.require(spaceId)
    if (files.length === 0) return client.send(channelId, text)
    const prepared: PreparedFile[] = []
    for (const file of files) prepared.push(await prepareFile(file))
    const uploaded = await client.upload(channelId, prepared, onProgress, signal)
    try {
      await client.send(channelId, text, uploaded)
    } catch (err) {
      void client.discard(channelId, uploaded)
      throw err
    }
    uploaded.forEach((file, i) => {
      const { content, preview } = prepared[i]!
      this.files.add(file.id, content)
      if (file.preview && preview) this.files.add(file.preview.id, preview.content)
    })
  }

  /** Downloads and decrypts a file, or takes it from memory. */
  openFile(spaceId: string, channelId: string, ref: FileRef): Promise<Uint8Array> {
    return this.files.get(ref.id, ref.size, () => this.require(spaceId).download(channelId, ref))
  }

  editText(
    spaceId: string,
    channelId: string,
    message: ChatMessage,
    text: MessageDraft,
  ): Promise<void> {
    return this.require(spaceId).edit(channelId, message, text)
  }

  /** Adds an emoji to the person's reaction to a message, or takes it back. */
  toggleReaction(
    spaceId: string,
    channelId: string,
    message: ChatMessage,
    emoji: string,
  ): Promise<void> {
    return this.require(spaceId).toggleReaction(channelId, message, emoji)
  }

  /** Loads a message that another one answers and that is older than the loaded history. */
  loadQuoted(spaceId: string, channelId: string, reply: MessageRef): Promise<void> {
    return this.require(spaceId).loadQuoted(channelId, reply)
  }

  deleteMessage(spaceId: string, channelId: string, message: ChatMessage): Promise<void> {
    return this.require(spaceId).deleteMessage(channelId, message)
  }

  loadOlder(spaceId: string, channelId: string): Promise<void> {
    return this.require(spaceId).loadOlder(channelId)
  }

  loadNewer(spaceId: string, channelId: string): Promise<void> {
    return this.require(spaceId).loadNewer(channelId)
  }

  loadLatest(spaceId: string, channelId: string): Promise<void> {
    return this.require(spaceId).loadLatest(channelId)
  }

  /** Loads a message and those around it. Resolves to false if it does not exist any more. */
  loadAround(spaceId: string, channelId: string, seq: number): Promise<boolean> {
    return this.require(spaceId).loadAround(channelId, seq)
  }

  /** Opens the channel of a message and leads to it. */
  openMessage(spaceId: string, channelId: string, seq: number): void {
    // What was loaded of another channel may be outdated, so it starts from scratch.
    if (this.active?.channelId !== channelId) {
      store.set((s) => ({
        messages: { ...s.messages, [channelId]: [] },
        detached: { ...s.detached, [channelId]: false },
      }))
    }
    store.set({ jump: { channelId, seq } })
    const kind = store.get().spaces[spaceId]?.kind
    navigate(kind === 'dm' ? { name: 'dm', spaceId } : { name: 'guild', spaceId, channelId })
  }

  // ---------- Creating and joining ----------

  private async ticket(spaceId: string): Promise<{ ticket: string; nonce: string }> {
    const nonce = randomKey()
    const { ticket } = await api.post<{ ticket: string }>('/space-tickets', {
      commitment: spaceTicketCommitment(spaceId, nonce),
    })
    return { ticket, nonce }
  }

  /** Saves a new membership to the keyring first, so a crash never leaves it unreachable. */
  private async claimKeyringSlot(spaceId: string, item: KeyringSpace): Promise<void> {
    const saved = await this.keyring.updateSpace(spaceId, (cur) => cur ?? item)
    if (!saved || saved.memberId !== item.memberId) throw new Error('already joining')
  }

  private async abandon(spaceId: string, memberId: string): Promise<void> {
    await this.keyring
      .updateSpace(spaceId, (cur) => (cur && cur.memberId === memberId ? null : cur))
      .catch(() => undefined)
    await this.db.deletePrefix(`kp:${spaceId}:`)
    await this.db.deletePrefix(`kplr:${spaceId}:`)
  }

  /**
   * Claims the keyring slot, then lets `register` make the membership on the server. Until the
   * client is in place, keyring changes leave this space alone.
   */
  private async join(
    spaceId: string,
    item: KeyringSpace,
    register: (client: SpaceClient) => Promise<void>,
  ): Promise<SpaceClient> {
    this.joining.add(spaceId)
    try {
      await this.claimKeyringSlot(spaceId, item)
      const client = new SpaceClient(this, spaceId)
      try {
        await register(client)
      } catch (err) {
        await this.abandon(spaceId, item.memberId)
        throw err
      }
      return await this.addClient(spaceId, client)
    } finally {
      this.joining.delete(spaceId)
    }
  }

  private async createSpace(
    kind: SpaceKind,
    options: {
      name?: string
      channelName?: string
      joinSecretHash?: string
      proofKey?: string
      peer?: { spaceId: string; memberId: string }
    },
  ): Promise<{ spaceId: string; channelId: string; memberId: string; memberKey: string }> {
    const spaceId = randomId()
    const channelId = randomId()
    const keys = [createSpaceKey()]
    const { item, member } = await prepareMembership(spaceId, kind, keys, {
      ...(options.proofKey ? { proofKey: options.proofKey } : {}),
      ...(options.peer ? { peer: options.peer } : {}),
    })
    member.profile = await sealProfile(keys, spaceId, item.memberId, {
      v: 2,
      displayName: this.displayName(),
    })
    const client = await this.join(spaceId, item, async (client) => {
      const device = await client.registration()
      const group = await createSpaceGroup(client.device, spaceId, 0, DEFAULT_CIPHERSUITE)
      await spaceRequest('POST', spaceId, '', {
        ...(await this.ticket(spaceId)),
        ciphersuite: DEFAULT_CIPHERSUITE,
        kind,
        ...(options.name ? { name: await sealSpaceName(keys, spaceId, options.name) } : {}),
        member,
        device,
        channels: [
          {
            id: channelId,
            kind: 'text',
            ...(options.channelName
              ? { name: await sealChannelName(keys, spaceId, channelId, options.channelName) }
              : {}),
          },
        ],
        ...(options.joinSecretHash ? { joinSecretHash: options.joinSecretHash } : {}),
      })
      await client.adoptGroup(group)
    })
    await this.syncSpace(client)
    return { spaceId, channelId, memberId: item.memberId, memberKey: item.memberKey.pub }
  }

  async createGuild(
    name: string,
    channelName: string,
  ): Promise<{ spaceId: string; channelId: string }> {
    const { spaceId, channelId } = await this.createSpace('guild', { name, channelName })
    return { spaceId, channelId }
  }

  async previewInvite(
    spaceId: string,
    secret: string,
  ): Promise<{ name: string; memberCount: number; expiresAt: number }> {
    const parts = inviteParts(secret)
    const res = await spaceRequest<InvitePreview>(
      'GET',
      spaceId,
      `/invites/${encodeURIComponent(parts.code)}`,
    )
    const preview = await openInvitePreview(parts.key, spaceId, res.preview)
    return { name: preview.name, memberCount: res.memberCount, expiresAt: res.expiresAt }
  }

  async createInvite(
    spaceId: string,
    ttlSeconds: number,
  ): Promise<{ url: string; expiresAt: number }> {
    const client = this.require(spaceId)
    const name = store.get().spaces[spaceId]?.name
    if (!name) throw new NotReadyError()
    const { secret, expiresAt } = await client.createInvite(name, ttlSeconds)
    return { url: `${location.origin}/#/invite/${spaceId}/${secret}`, expiresAt }
  }

  async acceptInvite(spaceId: string, secret: string): Promise<void> {
    if (this.keyring.getSpace(spaceId)) return
    const parts = inviteParts(secret)
    const { item, member } = await prepareMembership(spaceId, 'guild', [], {})
    const client = await this.join(spaceId, item, async (client) => {
      const device = await client.registration()
      await spaceRequest('POST', spaceId, `/invites/${encodeURIComponent(parts.code)}`, {
        ...(await this.ticket(spaceId)),
        member,
        device,
        proof: joinProof(inviteProofKey(parts.key), spaceId, item.memberId, item.memberKey.pub),
      })
    })
    void this.syncSpace(client)
  }

  /** Opens the direct message with a member of a guild, creating it if needed. */
  async openDm(guildId: string, peerMemberId: string): Promise<string> {
    for (const s of this.keyring.listSpaces()) {
      if (s.kind === 'dm' && s.peer?.spaceId === guildId && s.peer.memberId === peerMemberId) {
        return s.spaceId
      }
    }
    const guild = this.require(guildId)
    const snap = guild.snapshot ?? (await guild.refresh())
    const peer = snap.members.find((m) => m.memberId === peerMemberId && !m.left)
    if (!peer) throw new NotReadyError()
    const joinSecret = randomKey()
    const proofKey = randomKey()
    const created = await this.createSpace('dm', {
      joinSecretHash: hashSecret(joinSecret),
      proofKey,
      peer: { spaceId: guildId, memberId: peerMemberId },
    })
    const guildItem = guild.item
    const invite: DmInvite = {
      v: 2,
      t: 'dm_invite',
      spaceId: created.spaceId,
      joinSecret,
      proofKey,
      peerMemberId: created.memberId,
      peerKey: created.memberKey,
      from: guildItem.memberId,
    }
    const data = await sealMailbox(
      { spaceId: guildId, to: peerMemberId },
      peer.mailboxKey,
      { memberId: guildItem.memberId, priv: guildItem.memberKey.priv },
      invite,
    )
    await guild.call('POST', '/mailbox', { to: peerMemberId, data })
    return created.spaceId
  }

  private async processMailbox(spaceId: string): Promise<void> {
    const client = this.clients.get(spaceId)
    if (!client || this.mailboxRunning.has(spaceId)) return
    this.mailboxRunning.add(spaceId)
    try {
      for (const { id, invite } of await client.readMailbox()) {
        let done = true
        if (!this.keyring.getSpace(invite.spaceId)) {
          try {
            await this.joinDm(spaceId, invite)
          } catch (err) {
            // Used up or deleted invites are dropped; anything else is retried later.
            done = isApiError(err, 'not_found') || isApiError(err, 'limit_reached')
          }
        }
        if (done) await client.call('DELETE', `/mailbox/${id}`).catch(() => undefined)
      }
    } catch {
      // Retried on the next mailbox event or sync.
    } finally {
      this.mailboxRunning.delete(spaceId)
    }
  }

  private async joinDm(guildId: string, invite: DmInvite): Promise<void> {
    const spaceId = invite.spaceId
    const { item, member } = await prepareMembership(spaceId, 'dm', [], {
      proofKey: invite.proofKey,
      peer: { spaceId: guildId, memberId: invite.from },
      ledger: { [invite.peerMemberId]: invite.peerKey },
    })
    const client = await this.join(spaceId, item, async (client) => {
      const device = await client.registration()
      await spaceRequest('POST', spaceId, '/join', {
        ...(await this.ticket(spaceId)),
        joinSecret: invite.joinSecret,
        member,
        device,
        proof: joinProof(
          fromBase64Url(invite.proofKey),
          spaceId,
          item.memberId,
          item.memberKey.pub,
        ),
      })
    })
    void this.syncSpace(client)
  }

  async leaveSpace(spaceId: string): Promise<void> {
    await this.require(spaceId).call('POST', '/leave')
    await this.forgetSpace(spaceId, true)
  }

  async deleteSpace(spaceId: string): Promise<void> {
    await this.require(spaceId).call('DELETE', '')
    await this.forgetSpace(spaceId, true)
  }

  // ---------- Safety codes ----------

  safetyCode(spaceId: string, memberId: string): SafetyCode | null {
    return this.clients.get(spaceId)?.safetyCode(memberId) ?? null
  }

  async markVerified(spaceId: string, memberId: string, fingerprint: string | null): Promise<void> {
    const key = `${spaceId}:${memberId}`
    await this.keyring.updateRoot((root) => {
      const verified = Object.fromEntries(Object.entries(root.verified).filter(([k]) => k !== key))
      if (fingerprint) verified[key] = { fingerprint, at: Date.now() }
      return { ...root, verified }
    })
    store.set({ verified: this.keyring.getRoot().verified })
  }

  // ---------- Calls ----------

  hasGroup(spaceId: string): boolean {
    return this.clients.get(spaceId)?.hasGroup() ?? false
  }
}
