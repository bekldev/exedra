import {
  type AppPayload,
  type ChannelEvent,
  type ChannelState,
  type GuildSnapshot,
  type MeResponse,
  type MessagesPage,
  type ServerEvent,
  type StoredMessage,
  type SyncResponse,
  type WelcomeItem,
  CIPHERSUITES,
  LIMITS,
  decodePayload,
  encodePayload,
  fromBase64Url,
  toBase64Url,
} from '@exedra/protocol'
import {
  type DeviceKeys,
  type GroupHandle,
  type SafetyCode,
  type StoredKeyPackage,
  commitMembershipChanges,
  createChannelGroup,
  createDeviceKeys,
  createKeyPackages,
  decodeGroup,
  encodeGroup,
  encryptApplication,
  exportCallKey,
  groupEpoch,
  groupIdFor,
  joinFromWelcome,
  processIncoming,
  safetyCodeFromGroup,
} from '@exedra/crypto'
import { api, isApiError } from './api.ts'
import type { SecureStore } from './db.ts'
import { type ChatMessage, store } from './store.ts'
import { SocketManager } from './socket.ts'

const KEY_PACKAGE_TARGET = 6
const KEY_PACKAGE_BATCH = 8
const HISTORY_WINDOW = 200

interface LocalGroup {
  generation: number
  cursor: number
  group: GroupHandle
}

interface StoredGroup {
  generation: number
  cursor: number
  state: Uint8Array
}

class Queue {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.catch(() => undefined)
    return next
  }
}

const pad = (seq: number) => String(seq).padStart(12, '0')

/**
 * Client side of Exedra: keeps the device keys, one MLS group per channel and the decrypted
 * history. All plaintext stays in this browser, encrypted at rest by SecureStore.
 */
export class Engine {
  private readonly queues = new Map<string, Queue>()
  private readonly groups = new Map<string, LocalGroup>()
  private readonly keyPackages = new Map<string, StoredKeyPackage>()
  private readonly channelGuild = new Map<string, string | null>()
  private sockets: SocketManager | null = null
  private activeChannel: string | null = null
  private stopped = false
  private readonly epochListeners = new Set<(channelId: string) => void>()

  readonly db: SecureStore
  readonly device: DeviceKeys
  me: MeResponse

  private constructor(db: SecureStore, device: DeviceKeys, me: MeResponse) {
    this.db = db
    this.device = device
    this.me = me
  }

  /** Opens local state for the signed-in device, creating device keys on first use. */
  static async start(db: SecureStore, me: MeResponse): Promise<Engine> {
    let device = await db.get<DeviceKeys>('device')
    if (device && (device.userId !== me.userId || device.deviceId !== me.deviceId)) {
      await db.deletePrefix('')
      device = null
    }
    if (!device) {
      device = await createDeviceKeys(me.userId, me.deviceId)
      await db.put('device', device)
    }
    const engine = new Engine(db, device, me)
    for (const kp of await db.list<StoredKeyPackage>('kp:')) engine.keyPackages.set(kp.ref, kp)
    const verified: Record<string, { fingerprint: string; at: number }> = {}
    for (const v of await db.list<{ userId: string; fingerprint: string; at: number }>(
      'verified:',
    )) {
      verified[v.userId] = { fingerprint: v.fingerprint, at: v.at }
    }
    store.set({ me, verified })
    await engine.ensureKeyPackages()
    await engine.refreshAll()
    engine.connect()
    void engine.syncEverything()
    return engine
  }

  stop(): void {
    this.stopped = true
    this.sockets?.close()
  }

  private queue(channelId: string): Queue {
    let q = this.queues.get(channelId)
    if (!q) {
      q = new Queue()
      this.queues.set(channelId, q)
    }
    return q
  }

  private setStatus(channelId: string, status: 'syncing' | 'ready' | 'waiting' | 'error'): void {
    store.set((s) => ({ status: { ...s.status, [channelId]: status } }))
  }

  // ---------- Account state ----------

  async refreshMe(): Promise<void> {
    this.me = await api.get<MeResponse>('/me')
    store.set({ me: this.me })
    for (const dm of this.me.dms) this.channelGuild.set(dm.channelId, null)
  }

  async refreshGuild(guildId: string): Promise<GuildSnapshot | null> {
    try {
      const snap = await api.get<GuildSnapshot>(`/guilds/${guildId}`)
      for (const c of snap.channels) this.channelGuild.set(c.id, guildId)
      store.set((s) => ({
        guilds: { ...s.guilds, [guildId]: snap },
        calls: { ...s.calls, ...snap.calls },
      }))
      return snap
    } catch (err) {
      if (isApiError(err, 'not_found') || isApiError(err, 'forbidden')) {
        store.set((s) => {
          return {
            guilds: Object.fromEntries(Object.entries(s.guilds).filter(([k]) => k !== guildId)),
          }
        })
        return null
      }
      throw err
    }
  }

  async refreshAll(): Promise<void> {
    await this.refreshMe()
    await Promise.all(this.me.guilds.map((g) => this.refreshGuild(g.id)))
    this.sockets?.setGuilds(this.me.guilds.map((g) => g.id))
  }

  private allChannelIds(): string[] {
    const ids: string[] = this.me.dms.map((d) => d.channelId)
    for (const g of Object.values(store.get().guilds)) for (const c of g.channels) ids.push(c.id)
    return ids
  }

  async syncEverything(): Promise<void> {
    await this.processWelcomes()
    for (const id of this.allChannelIds()) {
      if (this.stopped) return
      await this.syncChannel(id).catch(() => this.setStatus(id, 'error'))
    }
  }

  // ---------- Realtime ----------

  private wasOffline = false

  private connect(): void {
    this.sockets = new SocketManager(
      (event) => void this.onEvent(event).catch(() => undefined),
      (online) => {
        store.set({ online })
        if (online && this.wasOffline) void this.syncEverything()
        this.wasOffline = !online
      },
    )
    this.sockets.setGuilds(this.me.guilds.map((g) => g.id))
  }

  private async onEvent(event: ServerEvent): Promise<void> {
    switch (event.type) {
      case 'welcome':
        await this.processWelcomes()
        break
      case 'account_changed':
        await this.refreshMe()
        for (const dm of this.me.dms) void this.syncChannel(dm.channelId)
        break
      case 'guild_changed': {
        const before = new Set(this.me.guilds.map((g) => g.id))
        if (!before.has(event.guildId)) await this.refreshMe()
        this.sockets?.setGuilds(this.me.guilds.map((g) => g.id))
        const snap = await this.refreshGuild(event.guildId)
        if (snap) for (const c of snap.channels) void this.syncChannel(c.id)
        break
      }
      case 'guild_removed':
        await this.refreshMe()
        this.sockets?.setGuilds(this.me.guilds.map((g) => g.id))
        store.set((s) => {
          return {
            guilds: Object.fromEntries(
              Object.entries(s.guilds).filter(([k]) => k !== event.guildId),
            ),
          }
        })
        break
      case 'channel':
        await this.onChannelEvent(event.channelId, event.event)
        break
      case 'call':
        store.set((s) => ({ calls: { ...s.calls, [event.channelId]: event.participants } }))
        break
      case 'session_revoked':
        location.reload()
        break
      case 'hello':
        break
    }
  }

  private async onChannelEvent(channelId: string, event: ChannelEvent): Promise<void> {
    if (event.kind === 'deleted') {
      await this.removeLocalMessage(channelId, event.seq)
      return
    }
    if (event.kind === 'sync') {
      await this.syncChannel(channelId)
      return
    }
    const message = event.message
    await this.queue(channelId).run(async () => {
      const local = await this.loadGroup(channelId)
      if (local && message.seq === local.cursor + 1 && message.generation === local.generation) {
        if (!(await this.applyMessages(channelId, local, [message]))) return
        await this.saveGroup(channelId, local)
        await api.post(`/channels/${channelId}/ack`, { seq: local.cursor }).catch(() => undefined)
      } else if (local) {
        await this.catchUp(channelId)
      }
    })
    if (message.kind === 'commit') this.epochListeners.forEach((l) => l(channelId))
  }

  setActiveChannel(channelId: string | null): void {
    this.activeChannel = channelId
    if (channelId) {
      store.set((s) => ({ unread: { ...s.unread, [channelId]: 0 } }))
      void this.loadHistory(channelId)
      void this.syncChannel(channelId)
    }
  }

  onEpochChange(listener: (channelId: string) => void): () => void {
    this.epochListeners.add(listener)
    return () => this.epochListeners.delete(listener)
  }

  // ---------- Key packages and welcomes ----------

  async ensureKeyPackages(): Promise<void> {
    const { counts } = await api.get<{ counts: Record<string, number> }>('/me/key-packages')
    const hasLastResort = (await this.db.get<boolean>('kp-last-resort')) === true
    for (const suite of CIPHERSUITES) {
      const items: { ciphersuite: string; data: string; lastResort: boolean }[] = []
      if ((counts[suite] ?? 0) < KEY_PACKAGE_TARGET) {
        const gen = await createKeyPackages(this.device, suite, KEY_PACKAGE_BATCH, false)
        for (const kp of gen.stored) await this.storeKeyPackage(kp)
        items.push(...gen.upload)
      }
      if (!hasLastResort) {
        const gen = await createKeyPackages(this.device, suite, 1, true)
        for (const kp of gen.stored) await this.storeKeyPackage(kp)
        items.push(...gen.upload)
      }
      if (items.length > 0) await api.post('/me/key-packages', { keyPackages: items })
    }
    if (!hasLastResort) await this.db.put('kp-last-resort', true)
  }

  private async storeKeyPackage(kp: StoredKeyPackage): Promise<void> {
    this.keyPackages.set(kp.ref, kp)
    await this.db.put(`kp:${kp.ref}`, kp)
  }

  private welcomeRunning: Promise<void> | null = null

  processWelcomes(): Promise<void> {
    this.welcomeRunning ??= this.processWelcomesInner().finally(() => {
      this.welcomeRunning = null
    })
    return this.welcomeRunning
  }

  private async processWelcomesInner(): Promise<void> {
    const { welcomes } = await api.get<{ welcomes: WelcomeItem[] }>('/me/welcomes')
    const latest = new Map<string, WelcomeItem>()
    for (const w of welcomes) latest.set(w.channelId, w)
    let used = false
    for (const w of latest.values()) {
      await this.queue(w.channelId).run(async () => {
        try {
          const { group, usedRef } = await joinFromWelcome(
            fromBase64Url(w.data),
            groupIdFor(w.channelId, w.generation),
            (ref) => this.keyPackages.get(ref),
          )
          const state = await api.get<ChannelState>(`/channels/${w.channelId}`)
          if (state.generation === w.generation && state.inGroup && state.joinedSeq !== null) {
            await this.saveGroup(w.channelId, {
              generation: w.generation,
              cursor: state.joinedSeq,
              group,
            })
          }
          const kp = this.keyPackages.get(usedRef)
          if (kp && !kp.lastResort) {
            this.keyPackages.delete(usedRef)
            await this.db.delete(`kp:${usedRef}`)
          }
          used = true
        } catch {
          // The welcome is stale or was not meant for any key package of this device.
        }
      })
    }
    for (const w of welcomes) await api.del(`/me/welcomes/${w.id}`).catch(() => undefined)
    if (used) await this.ensureKeyPackages()
    for (const w of latest.values()) void this.syncChannel(w.channelId)
  }

  // ---------- Group state ----------

  private async loadGroup(channelId: string): Promise<LocalGroup | null> {
    const cached = this.groups.get(channelId)
    if (cached) return cached
    const stored = await this.db.get<StoredGroup>(`group:${channelId}`)
    if (!stored) return null
    const local = {
      generation: stored.generation,
      cursor: stored.cursor,
      group: decodeGroup(stored.state),
    }
    this.groups.set(channelId, local)
    return local
  }

  private async saveGroup(channelId: string, local: LocalGroup): Promise<void> {
    this.groups.set(channelId, local)
    await this.db.put(`group:${channelId}`, {
      generation: local.generation,
      cursor: local.cursor,
      state: encodeGroup(local.group),
    } satisfies StoredGroup)
  }

  private async dropGroup(channelId: string): Promise<void> {
    this.groups.delete(channelId)
    await this.db.delete(`group:${channelId}`)
  }

  /** Brings one channel up to date: creates or joins its group, catches up and adds new devices. */
  syncChannel(channelId: string): Promise<void> {
    return this.queue(channelId).run(() => this.syncChannelInner(channelId))
  }

  private async syncChannelInner(channelId: string): Promise<void> {
    if (this.stopped) return
    if (!this.groups.has(channelId)) this.setStatus(channelId, 'syncing')
    let state: ChannelState
    try {
      state = await api.get<ChannelState>(`/channels/${channelId}`)
    } catch (err) {
      if (isApiError(err, 'forbidden') || isApiError(err, 'not_found')) {
        await this.dropGroup(channelId)
        this.setStatus(channelId, 'error')
        return
      }
      throw err
    }
    let local = await this.loadGroup(channelId)
    if (local && local.generation !== state.generation) {
      await this.dropGroup(channelId)
      local = null
    }
    if (!state.initialized) {
      const group = await createChannelGroup(
        this.device,
        channelId,
        state.generation,
        state.ciphersuite,
      )
      try {
        state = await api.post<ChannelState>(`/channels/${channelId}/init`, {
          generation: state.generation,
          ciphersuite: state.ciphersuite,
        })
        local = { generation: state.generation, cursor: state.lastSeq, group }
        await this.saveGroup(channelId, local)
      } catch (err) {
        if (!isApiError(err, 'conflict') && !isApiError(err, 'stale_epoch')) throw err
        state = await api.get<ChannelState>(`/channels/${channelId}`)
      }
    }
    if (!state.inGroup) {
      if (local) await this.dropGroup(channelId)
      this.setStatus(channelId, 'waiting')
      return
    }
    if (!local) {
      this.setStatus(channelId, 'waiting')
      await api.post(`/channels/${channelId}/rejoin`).catch(() => undefined)
      return
    }
    const ok = await this.catchUp(channelId)
    if (!ok) return
    if (state.pendingAdds + state.pendingRemoves > 0) await this.commitPending(channelId)
    this.setStatus(channelId, 'ready')
  }

  /** Fetches and applies everything after the local cursor. Returns false if the group broke. */
  private async catchUp(channelId: string): Promise<boolean> {
    let local = await this.loadGroup(channelId)
    while (local) {
      const page = await api.get<MessagesPage>(
        `/channels/${channelId}/messages?after=${local.cursor}&limit=${LIMITS.messagesPerPage}`,
      )
      if (page.messages.length === 0) break
      const ok = await this.applyMessages(channelId, local, page.messages)
      if (!ok) return false
      await this.saveGroup(channelId, local)
      if (page.messages.length < LIMITS.messagesPerPage) break
      local = await this.loadGroup(channelId)
    }
    if (local)
      await api.post(`/channels/${channelId}/ack`, { seq: local.cursor }).catch(() => undefined)
    return true
  }

  private async applyMessages(
    channelId: string,
    local: LocalGroup,
    messages: StoredMessage[],
  ): Promise<boolean> {
    for (const m of messages) {
      if (m.seq <= local.cursor) continue
      if (m.generation !== local.generation) {
        local.cursor = m.seq
        continue
      }
      if (m.senderDeviceId === this.device.deviceId) {
        if (m.kind === 'commit' && groupEpoch(local.group) <= m.epoch)
          return this.breakGroup(channelId)
        local.cursor = m.seq
        continue
      }
      try {
        const result = await processIncoming(local.group, fromBase64Url(m.data))
        local.group = result.group
        if (result.kind === 'application') {
          await this.applyPayload(channelId, m, result.sender, result.plaintext)
        } else if (result.removedSelf) {
          await this.dropGroup(channelId)
          this.setStatus(channelId, 'waiting')
          return false
        }
      } catch {
        if (m.kind === 'commit') return this.breakGroup(channelId)
        await this.storeMessage(channelId, {
          seq: m.seq,
          senderUserId: m.senderUserId,
          senderDeviceId: m.senderDeviceId,
          ts: m.ts,
          body: '',
          edited: false,
          undecryptable: true,
        })
      }
      local.cursor = m.seq
    }
    return true
  }

  private async breakGroup(channelId: string): Promise<boolean> {
    await this.dropGroup(channelId)
    this.setStatus(channelId, 'waiting')
    await api.post(`/channels/${channelId}/rejoin`).catch(() => undefined)
    return false
  }

  private async commitPending(channelId: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const sync = await api.post<SyncResponse>(`/channels/${channelId}/sync`)
      if (sync.adds.length === 0 && sync.removes.length === 0) return
      const local = await this.loadGroup(channelId)
      if (!local) return
      if (sync.generation !== local.generation || sync.epoch !== groupEpoch(local.group)) {
        if (!(await this.catchUp(channelId))) return
        continue
      }
      const removes = sync.removes.map((r) => r.deviceId)
      let adds = sync.adds
      let out
      try {
        out = await commitMembershipChanges(local.group, adds, removes, fromBase64Url)
      } catch {
        const valid = []
        for (const add of adds) {
          try {
            await commitMembershipChanges(local.group, [add], [], fromBase64Url)
            valid.push(add)
          } catch {
            // Skip key packages that fail validation; the device stays pending.
          }
        }
        adds = valid
        if (adds.length === 0 && removes.length === 0) return
        out = await commitMembershipChanges(local.group, adds, removes, fromBase64Url)
      }
      try {
        await api.post(`/channels/${channelId}/commit`, {
          generation: local.generation,
          epoch: groupEpoch(local.group),
          commit: toBase64Url(out.commit),
          ...(out.welcome ? { welcome: toBase64Url(out.welcome) } : {}),
          added: out.added.map((a) => a.deviceId),
          removed: out.removed.map((r) => r.deviceId),
        })
        local.group = out.accepted
        await this.saveGroup(channelId, local)
        this.epochListeners.forEach((l) => l(channelId))
        return
      } catch (err) {
        if (!isApiError(err, 'stale_epoch')) throw err
        if (!(await this.catchUp(channelId))) return
      }
    }
  }

  // ---------- Messages ----------

  private async applyPayload(
    channelId: string,
    m: StoredMessage,
    sender: { userId: string; deviceId: string },
    plaintext: Uint8Array,
  ): Promise<void> {
    let payload: AppPayload
    try {
      payload = decodePayload(plaintext)
    } catch {
      return
    }
    if (payload.t === 'text') {
      await this.storeMessage(channelId, {
        seq: m.seq,
        senderUserId: sender.userId,
        senderDeviceId: sender.deviceId,
        ts: m.ts,
        body: payload.body,
        edited: false,
      })
      if (this.activeChannel !== channelId) {
        store.set((s) => ({ unread: { ...s.unread, [channelId]: (s.unread[channelId] ?? 0) + 1 } }))
      }
    } else if (payload.t === 'edit') {
      const target = await this.db.get<ChatMessage>(`msg:${channelId}:${pad(payload.target)}`)
      if (target && target.senderUserId === sender.userId) {
        await this.storeMessage(channelId, { ...target, body: payload.body, edited: true })
      }
    } else if (payload.t === 'delete') {
      const target = await this.db.get<ChatMessage>(`msg:${channelId}:${pad(payload.target)}`)
      if (target && target.senderUserId === sender.userId)
        await this.removeLocalMessage(channelId, payload.target)
    }
  }

  private async storeMessage(channelId: string, message: ChatMessage): Promise<void> {
    await this.db.put(`msg:${channelId}:${pad(message.seq)}`, message)
    store.set((s) => {
      const list = (s.messages[channelId] ?? []).filter((x) => x.seq !== message.seq)
      list.push(message)
      list.sort((a, b) => a.seq - b.seq)
      return { messages: { ...s.messages, [channelId]: list.slice(-HISTORY_WINDOW) } }
    })
  }

  private async removeLocalMessage(channelId: string, seq: number): Promise<void> {
    await this.db.delete(`msg:${channelId}:${pad(seq)}`)
    store.set((s) => ({
      messages: {
        ...s.messages,
        [channelId]: (s.messages[channelId] ?? []).filter((x) => x.seq !== seq),
      },
    }))
  }

  async loadHistory(channelId: string): Promise<void> {
    const list = await this.db.list<ChatMessage>(`msg:${channelId}:`, {
      reverse: true,
      limit: HISTORY_WINDOW,
    })
    list.reverse()
    store.set((s) => ({ messages: { ...s.messages, [channelId]: list } }))
  }

  private sendPayload(channelId: string, payload: AppPayload): Promise<number> {
    return this.queue(channelId).run(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const local = await this.loadGroup(channelId)
        if (!local) throw new Error('not_ready')
        const epoch = groupEpoch(local.group)
        const { data, group } = await encryptApplication(local.group, encodePayload(payload))
        local.group = group
        await this.saveGroup(channelId, local)
        try {
          const { seq } = await api.post<{ seq: number }>(`/channels/${channelId}/messages`, {
            generation: local.generation,
            epoch,
            data: toBase64Url(data),
          })
          return seq
        } catch (err) {
          if (!isApiError(err, 'stale_epoch') && !isApiError(err, 'sync_required')) throw err
          await this.syncChannelInner(channelId)
        }
      }
      throw new Error('send_failed')
    })
  }

  async sendText(channelId: string, body: string): Promise<void> {
    const seq = await this.sendPayload(channelId, { v: 1, t: 'text', body })
    await this.storeMessage(channelId, {
      seq,
      senderUserId: this.me.userId,
      senderDeviceId: this.device.deviceId,
      ts: Date.now(),
      body,
      edited: false,
    })
  }

  async editText(channelId: string, target: ChatMessage, body: string): Promise<void> {
    await this.sendPayload(channelId, { v: 1, t: 'edit', target: target.seq, body })
    await this.storeMessage(channelId, { ...target, body, edited: true })
  }

  async deleteMessage(channelId: string, target: ChatMessage): Promise<void> {
    await this.sendPayload(channelId, { v: 1, t: 'delete', target: target.seq })
    if (target.senderDeviceId === this.device.deviceId || target.senderUserId === this.me.userId) {
      await api.del(`/channels/${channelId}/messages/${target.seq}`).catch(() => undefined)
    }
    await this.removeLocalMessage(channelId, target.seq)
  }

  hasGroup(channelId: string): boolean {
    return this.groups.has(channelId)
  }

  // ---------- Safety codes ----------

  async safetyCode(peerUserId: string, preferredChannel?: string): Promise<SafetyCode | null> {
    const dm = this.me.dms.find((d) => d.peerId === peerUserId)
    const candidates = [preferredChannel, dm?.channelId, ...this.allChannelIds()].filter(
      (x): x is string => !!x,
    )
    for (const channelId of candidates) {
      const local = await this.loadGroup(channelId)
      if (!local) continue
      const code = safetyCodeFromGroup(local.group, this.me.userId, peerUserId)
      if (code) return code
    }
    return null
  }

  async markVerified(peerUserId: string, fingerprint: string | null): Promise<void> {
    if (fingerprint) {
      const entry = { userId: peerUserId, fingerprint, at: Date.now() }
      await this.db.put(`verified:${peerUserId}`, entry)
      store.set((s) => ({
        verified: { ...s.verified, [peerUserId]: { fingerprint, at: entry.at } },
      }))
    } else {
      await this.db.delete(`verified:${peerUserId}`)
      store.set((s) => {
        return {
          verified: Object.fromEntries(
            Object.entries(s.verified).filter(([k]) => k !== peerUserId),
          ),
        }
      })
    }
  }

  // ---------- Calls ----------

  async callKey(
    channelId: string,
    deviceId: string,
  ): Promise<{ key: Uint8Array; epoch: number } | null> {
    const local = await this.loadGroup(channelId)
    if (!local) return null
    return { key: await exportCallKey(local.group, deviceId), epoch: groupEpoch(local.group) }
  }

  // ---------- Account ----------

  async wipeLocal(): Promise<void> {
    this.stop()
    await this.db.wipe()
  }
}
