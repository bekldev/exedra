import {
  type Attachment,
  CIPHERSUITES,
  type CiphersuiteName,
  type DeviceRegistration,
  type DmInvite,
  type FileRef,
  Handover as HandoverSchema,
  type HandshakeItem,
  type KeyringSpace,
  LIMITS,
  type MailboxItem,
  type MemberRegistration,
  type MemberToken,
  type ChangesPage,
  type MessagesPage,
  type MlsStatus,
  type Role,
  type SpaceEvent,
  type SpaceKind,
  type SpaceMember,
  type SpaceSnapshot,
  type StoredMessage,
  type StoredReaction,
  type SyncResponse,
  type WelcomeItem,
  decodeJson,
  encodeJson,
  fileChunkCount,
  fileChunkLength,
  fromBase64Url,
  randomId,
  toBase64Url,
} from '@exedra/protocol'
import {
  type AddRequest,
  type DeviceKeys,
  type GroupHandle,
  type SafetyCode,
  type StoredKeyPackage,
  certifyDevice,
  checkJoinProof,
  commitMembershipChanges,
  createFileRef,
  createInviteSecret,
  createKeyPackages,
  createMailboxKey,
  createSigningKey,
  createSpaceGroup,
  createSpaceKey,
  decodeGroup,
  decryptMessage,
  deriveDeviceKeys,
  deriveMdid,
  encodeGroup,
  encryptApplication,
  encryptMessage,
  exportCallKey,
  groupEpoch,
  groupIdFor,
  hashSecret,
  inviteParts,
  inviteProofKey,
  joinFromWelcome,
  memberSafetyCode,
  openChannelName,
  openFile,
  openInviteKey,
  openMailbox,
  openProfile,
  openReaction,
  openSpaceName,
  openTyping,
  processIncoming,
  randomKey,
  sealChannelName,
  sealFileChunk,
  sealInviteKey,
  sealInvitePreview,
  sealProfile,
  sealReaction,
  sealSpaceName,
  sealTyping,
  sealedFileSize,
  signMemberKeys,
  signWithDevice,
  verifyDeviceCert,
  verifyMemberKeys,
} from '@exedra/crypto'
import { isApiError, memberRequest, spaceRequest } from './api.ts'
import { TYPING_MAX_AGE_MS, showTyping, stopTyping } from './presence.ts'
import type { PushKeys } from './push.ts'
import type { IndexSource } from './search.ts'
import type { PreparedFile } from './attachments.ts'
import type { SecureStore } from './db.ts'
import type { Keyring } from './keyring.ts'
import {
  type ChannelView,
  type ChatMessage,
  type MemberView,
  type MessageDraft,
  type MessageRef,
  type Reaction,
  type SpaceStatus,
  type SpaceView,
  store,
} from './store.ts'

const KEY_PACKAGE_TARGET = 4
const KEY_PACKAGE_BATCH = 6
const PAGE_SIZE = 50
const TOKEN_MARGIN_MS = 60_000
const CHUNK_ATTEMPTS = 4

/** What a space needs from the rest of the client. */
export interface SpaceHost {
  readonly keyring: Keyring
  readonly db: SecureStore
  readonly deviceId: string
  seed(): string
  displayName(): string
  activeChannel(): string | null
  /** The account is no longer a member of this space. */
  removed(spaceId: string): void
  epochChanged(spaceId: string): void
  mailbox(spaceId: string): void
  /** Messages or channels changed, which matters to a search index on this device. */
  changed(spaceId: string, channelId?: string): void
}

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

/** Raised when this device cannot act in the space yet because a key is still on its way. */
export class NotReadyError extends Error {
  override name = 'NotReadyError'
  constructor() {
    super('not_ready')
  }
}

/** A fresh membership for a space this account is about to create or join. */
export async function prepareMembership(
  spaceId: string,
  kind: SpaceKind,
  keys: string[],
  extra: Partial<Pick<KeyringSpace, 'proofKey' | 'peer'>> & { ledger?: Record<string, string> },
): Promise<{ item: KeyringSpace; member: MemberRegistration }> {
  const memberId = randomId()
  const secret = randomKey()
  const memberKey = createSigningKey()
  const mailboxKey = await createMailboxKey()
  const item: KeyringSpace = {
    v: 2,
    t: 'space',
    spaceId,
    kind,
    memberId,
    secrets: [secret],
    memberKey,
    mailboxKey,
    keys,
    ledger: { ...extra.ledger, [memberId]: memberKey.pub },
    joinedAt: Date.now(),
    ...(extra.proofKey ? { proofKey: extra.proofKey } : {}),
    ...(extra.peer ? { peer: extra.peer } : {}),
  }
  const member: MemberRegistration = {
    memberId,
    secretHash: hashSecret(secret),
    signingKey: memberKey.pub,
    mailboxKey: mailboxKey.pub,
    keySig: signMemberKeys(memberKey.priv, spaceId, memberId, mailboxKey.pub),
  }
  return { item, member }
}

export function sortMessages(list: ChatMessage[]): ChatMessage[] {
  return [...list].sort((a, b) => a.seq - b.seq)
}

/**
 * One space as seen by this device: its member token, snapshot and decrypted names, the MLS
 * group that hands over space keys, and the channels' message history.
 */
export class SpaceClient {
  readonly spaceId: string
  snapshot: SpaceSnapshot | null = null
  private readonly host: SpaceHost
  private token: { value: string; expiresAt: number } | null = null
  private tokenPromise: Promise<string> | null = null
  private local: LocalGroup | null | undefined = undefined
  private readonly keyPackages = new Map<string, StoredKeyPackage>()
  private readonly queue = new Queue()
  private readonly pendingRaw = new Map<string, { channelId: string; message: StoredMessage }>()
  private readonly pendingReactions = new Map<
    string,
    { channelId: string; seq: number; reaction: StoredReaction }
  >()
  /** Changes to messages apply in the order in which they arrive. */
  private readonly changes = new Queue()
  private readonly loadingQuotes = new Set<string>()
  /** Device certificates that were checked already, with everything they depend on. */
  private readonly certified = new Map<string, boolean>()
  private deviceCache: DeviceKeys | null = null
  private pendingSync: Promise<void> | null = null
  private stopped = false
  private connected = false
  /** The member secret the server accepted last. */
  private secret: string | null = null

  constructor(host: SpaceHost, spaceId: string) {
    this.host = host
    this.spaceId = spaceId
  }

  get item(): KeyringSpace {
    const item = this.host.keyring.getSpace(this.spaceId)
    if (!item) throw new Error('space is no longer in the keyring')
    return item
  }

  get keys(): string[] {
    return this.item.keys
  }

  get mdid(): string {
    return deriveMdid(this.host.seed(), this.spaceId, this.host.deviceId)
  }

  get device(): DeviceKeys {
    const item = this.item
    if (!this.deviceCache || this.deviceCache.memberId !== item.memberId) {
      this.deviceCache = deriveDeviceKeys(
        this.host.seed(),
        this.spaceId,
        this.host.deviceId,
        item.memberId,
        this.mdid,
      )
    }
    return this.deviceCache
  }

  status(): SpaceStatus {
    if (!this.snapshot) return 'syncing'
    const keys = this.keys
    return keys.length > 0 && keys.length - 1 >= this.snapshot.mls.keyIndex ? 'ready' : 'waiting'
  }

  hasGroup(): boolean {
    return !!this.local
  }

  stop(): void {
    this.stopped = true
  }

  async start(): Promise<void> {
    for (const kp of await this.host.db.list<StoredKeyPackage>(`kp:${this.spaceId}:`)) {
      this.keyPackages.set(kp.ref, kp)
    }
    await this.loadGroup()
  }

  // ---------- Member token ----------

  async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt - Date.now() > TOKEN_MARGIN_MS) return this.token.value
    this.tokenPromise ??= this.authenticate().finally(() => {
      this.tokenPromise = null
    })
    return this.tokenPromise
  }

  /** A token, 'unregistered' if the secret is right but this device is unknown, or null. */
  private async tryAuth(): Promise<string | 'unregistered' | null> {
    const item = this.item
    for (const secret of item.secrets) {
      try {
        const res = await spaceRequest<MemberToken>('POST', this.spaceId, '/auth', {
          memberId: item.memberId,
          secret,
          mdid: this.mdid,
        })
        this.token = { value: res.token, expiresAt: res.expiresAt }
        this.secret = secret
        return res.token
      } catch (err) {
        if (isApiError(err, 'forbidden')) return 'unregistered'
        if (!isApiError(err, 'unauthorized')) throw err
      }
    }
    return null
  }

  private async authenticate(): Promise<string> {
    const unauthorized = () => Object.assign(new Error('unauthorized'), { code: 'unauthorized' })
    const token = await this.tryAuth()
    if (token === null) throw unauthorized()
    if (token !== 'unregistered') return token
    await this.registerDevice()
    const again = await this.tryAuth()
    if (again === null || again === 'unregistered') throw unauthorized()
    return again
  }

  /** Space request with this device's member token, renewed once if it has expired. */
  async call<T>(method: string, path: string, body?: unknown, binary = false): Promise<T> {
    const token = await this.getToken()
    try {
      return await memberRequest<T>(token, method, this.spaceId, path, body, binary)
    } catch (err) {
      if (!isApiError(err, 'unauthorized')) throw err
      this.token = null
      return memberRequest<T>(await this.getToken(), method, this.spaceId, path, body, binary)
    }
  }

  // ---------- Device registration and key packages ----------

  private async storeKeyPackages(items: StoredKeyPackage[]): Promise<void> {
    for (const kp of items) {
      this.keyPackages.set(kp.ref, kp)
      await this.host.db.put(`kp:${this.spaceId}:${kp.ref}`, kp)
    }
  }

  /** Registration data for this device, with new key packages for every ciphersuite. */
  async registration(): Promise<DeviceRegistration> {
    await this.host.db.deletePrefix(`kp:${this.spaceId}:`)
    await this.host.db.deletePrefix(`kplr:${this.spaceId}:`)
    this.keyPackages.clear()
    const device = this.device
    const keyPackages: DeviceRegistration['keyPackages'] = []
    for (const suite of CIPHERSUITES) {
      const normal = await createKeyPackages(device, suite, 3, false)
      const lastResort = await createKeyPackages(device, suite, 1, true)
      await this.storeKeyPackages([...normal.stored, ...lastResort.stored])
      keyPackages.push(...normal.upload, ...lastResort.upload)
      await this.host.db.put(`kplr:${this.spaceId}:${suite}`, true)
    }
    const item = this.item
    const signatureKey = toBase64Url(device.signaturePublicKey)
    return {
      mdid: this.mdid,
      signatureKey,
      cert: certifyDevice(
        item.memberKey.priv,
        this.spaceId,
        item.memberId,
        this.mdid,
        signatureKey,
      ),
      keyPackages,
    }
  }

  /**
   * Registers this device with the member secret. A device that was registered before gets new
   * key packages, and the group removes and adds it again.
   */
  async registerDevice(): Promise<void> {
    await this.dropGroup()
    const device = await this.registration()
    const item = this.item
    let last: unknown = null
    for (const secret of item.secrets) {
      try {
        await spaceRequest('POST', this.spaceId, '/devices', {
          memberId: item.memberId,
          secret,
          device,
        })
        return
      } catch (err) {
        last = err
        if (!isApiError(err, 'unauthorized')) throw err
      }
    }
    throw last
  }

  private async ensureKeyPackages(suite: CiphersuiteName): Promise<void> {
    const { counts } = await this.call<{ counts: Record<string, number> }>('GET', '/key-packages')
    if ((counts[suite] ?? 0) >= KEY_PACKAGE_TARGET) return
    const normal = await createKeyPackages(this.device, suite, KEY_PACKAGE_BATCH, false)
    await this.storeKeyPackages(normal.stored)
    const items = [...normal.upload]
    const lrSlot = `kplr:${this.spaceId}:${suite}`
    const needsLastResort = (await this.host.db.get<boolean>(lrSlot)) !== true
    if (needsLastResort) {
      const lastResort = await createKeyPackages(this.device, suite, 1, true)
      await this.storeKeyPackages(lastResort.stored)
      items.push(...lastResort.upload)
    }
    await this.call('POST', '/key-packages', { keyPackages: items })
    if (needsLastResort) await this.host.db.put(lrSlot, true)
  }

  // ---------- Snapshot and decrypted views ----------

  async refresh(): Promise<SpaceSnapshot> {
    const snap = await this.call<SpaceSnapshot>('GET', '')
    this.snapshot = snap
    await this.publish()
    return snap
  }

  private async openName(open: () => Promise<string>): Promise<string | null> {
    try {
      return await open()
    } catch {
      return null
    }
  }

  /** Decrypts names and profiles with the keys this device has and updates the app state. */
  async publish(): Promise<void> {
    const snap = this.snapshot
    if (!snap || this.stopped) return
    const item = this.host.keyring.getSpace(this.spaceId)
    if (!item) return
    const keys = item.keys
    const id = this.spaceId
    const name =
      snap.name && keys.length
        ? await this.openName(() => openSpaceName(keys, id, snap.name!))
        : null
    const channels: ChannelView[] = []
    for (const c of snap.channels) {
      channels.push({
        id: c.id,
        kind: c.kind,
        position: c.position,
        name:
          c.name && keys.length
            ? await this.openName(() => openChannelName(keys, id, c.id, c.name!))
            : null,
      })
    }
    channels.sort((a, b) => a.position - b.position)
    const members: MemberView[] = []
    for (const m of snap.members) {
      const profile =
        m.profile && keys.length
          ? await openProfile(keys, id, m.memberId, m.profile).catch(() => null)
          : null
      members.push({
        memberId: m.memberId,
        role: m.role,
        name: profile?.displayName ?? null,
        signingKey: item.ledger[m.memberId] ?? m.signingKey,
        left: m.left,
        deviceCount: m.devices.filter((d) => !d.removed).length,
      })
    }
    const me = members.find((m) => m.memberId === item.memberId)
    const view: SpaceView = {
      spaceId: id,
      kind: snap.kind,
      name,
      myMemberId: item.memberId,
      myRole: me?.role ?? 'member',
      members,
      channels,
      peer: item.peer ?? null,
      joinedAt: item.joinedAt,
      muted: snap.muted,
    }
    const safety: Record<string, string> = {}
    for (const m of members) {
      if (m.memberId === item.memberId) continue
      safety[`${id}:${m.memberId}`] = memberSafetyCode(
        { memberId: item.memberId, signingKey: item.memberKey.pub },
        { memberId: m.memberId, signingKey: m.signingKey },
      ).fingerprint
    }
    const channelIds = new Set(channels.map((c) => c.id))
    store.set((s) => {
      const calls = Object.fromEntries(Object.entries(s.calls).filter(([k]) => !channelIds.has(k)))
      for (const [k, v] of Object.entries(snap.calls)) if (v.length > 0) calls[k] = v
      return {
        spaces: { ...s.spaces, [id]: view },
        status: { ...s.status, [id]: this.status() },
        safety: { ...s.safety, ...safety },
        calls,
      }
    })
  }

  safetyCode(memberId: string): SafetyCode | null {
    const item = this.item
    const member = this.snapshot?.members.find((m) => m.memberId === memberId)
    if (!member || memberId === item.memberId) return null
    return memberSafetyCode(
      { memberId: item.memberId, signingKey: item.memberKey.pub },
      { memberId, signingKey: item.ledger[memberId] ?? member.signingKey },
    )
  }

  // ---------- Group state ----------

  private async loadGroup(): Promise<LocalGroup | null> {
    if (this.local !== undefined) return this.local
    const stored = await this.host.db.get<StoredGroup>(`group:${this.spaceId}`)
    this.local = stored
      ? { generation: stored.generation, cursor: stored.cursor, group: decodeGroup(stored.state) }
      : null
    return this.local
  }

  private async saveGroup(local: LocalGroup): Promise<void> {
    this.local = local
    await this.host.db.put(`group:${this.spaceId}`, {
      generation: local.generation,
      cursor: local.cursor,
      state: encodeGroup(local.group),
    } satisfies StoredGroup)
  }

  /** Takes over the group a newly created space starts with. */
  async adoptGroup(group: GroupHandle): Promise<void> {
    await this.saveGroup({ generation: 0, cursor: 0, group })
  }

  private async dropGroup(): Promise<void> {
    this.local = null
    await this.host.db.delete(`group:${this.spaceId}`)
  }

  /** Brings the space up to date. Calls made while one is waiting to run share it. */
  sync(): Promise<void> {
    if (this.pendingSync) return this.pendingSync
    const run = this.queue.run(async () => {
      this.pendingSync = null
      await this.syncInner()
    })
    this.pendingSync = run
    return run
  }

  private async syncInner(): Promise<void> {
    if (this.stopped) return
    let snap = await this.refresh()
    let local = await this.loadGroup()
    if (local && local.generation !== snap.mls.generation) {
      await this.dropGroup()
      local = null
    }
    if (!snap.mls.initialized) {
      const group = await createSpaceGroup(
        this.device,
        this.spaceId,
        snap.mls.generation,
        snap.mls.ciphersuite,
      )
      try {
        const status = await this.call<MlsStatus>('POST', '/init', {
          generation: snap.mls.generation,
          ciphersuite: snap.mls.ciphersuite,
        })
        local = { generation: status.generation, cursor: status.lastSeq, group }
        await this.saveGroup(local)
      } catch (err) {
        if (!isApiError(err, 'conflict') && !isApiError(err, 'stale_epoch')) throw err
      }
      snap = await this.refresh()
    }
    if (!local) {
      // A device the group has added joins from its welcome.
      await this.processWelcomes()
      local = await this.loadGroup()
      if (!local && snap.mls.inGroup) {
        // Added, but without a usable welcome: this device lost its group state. Register
        // again so the group re-adds it with fresh key packages.
        await this.registerDevice()
        await this.call('POST', '/rejoin')
      }
      snap = await this.refresh()
    }
    if (local && (await this.catchUp())) {
      snap = await this.refresh()
      const m = snap.mls
      if (m.inGroup && (m.pendingAdds + m.pendingRemoves > 0 || m.rotationNeeded)) {
        // Spread out the devices that all received the same event.
        await new Promise((r) => setTimeout(r, Math.random() * 800))
        await this.commitPending()
      }
    }
    await this.ensureKeyPackages(snap.mls.ciphersuite)
    await this.ensureProfile()
    await this.publish()
  }

  private async applyHandover(group: GroupHandle, data: string): Promise<GroupHandle> {
    const result = await processIncoming(group, fromBase64Url(data))
    if (result.kind !== 'application') return result.group
    const handover = decodeJson(HandoverSchema, result.plaintext)
    await this.host.keyring.addSpaceKeys(this.spaceId, handover.keys, handover.ledger)
    await this.redecryptPending()
    return result.group
  }

  private async processWelcomes(): Promise<void> {
    const { welcomes } = await this.call<{ welcomes: WelcomeItem[] }>('GET', '/welcomes')
    const generation = this.snapshot?.mls.generation
    const candidates = welcomes
      .filter((w) => w.generation === generation)
      .sort((a, b) => b.seq - a.seq)
    for (const w of candidates) {
      try {
        const { group, usedRef } = await joinFromWelcome(
          fromBase64Url(w.data),
          groupIdFor(this.spaceId, w.generation),
          (ref) => this.keyPackages.get(ref),
        )
        let joined = group
        if (w.handover) joined = await this.applyHandover(joined, w.handover).catch(() => joined)
        await this.saveGroup({ generation: w.generation, cursor: w.seq, group: joined })
        const kp = this.keyPackages.get(usedRef)
        if (kp && !kp.lastResort) {
          this.keyPackages.delete(usedRef)
          await this.host.db.delete(`kp:${this.spaceId}:${usedRef}`)
        }
        this.host.epochChanged(this.spaceId)
        break
      } catch {
        // Stale, or made for a key package this device no longer has.
      }
    }
    for (const w of welcomes) await this.call('DELETE', `/welcomes/${w.id}`).catch(() => undefined)
  }

  /** Applies the group's commits after the local cursor. Returns false if the group is gone. */
  private async catchUp(): Promise<boolean> {
    for (;;) {
      const local = await this.loadGroup()
      if (!local) return false
      const page = await this.call<{ items: HandshakeItem[]; lastSeq: number }>(
        'GET',
        `/handshake?after=${local.cursor}`,
      )
      for (const item of page.items) {
        if (item.seq <= local.cursor) continue
        if (item.kind === 'reset') {
          if (item.generation > local.generation) {
            await this.dropGroup()
            return false
          }
        } else if (item.generation === local.generation) {
          if (item.senderMdid === this.mdid) {
            // Our own commit: we applied it when the server accepted it, unless saving failed.
            if (groupEpoch(local.group) <= item.epoch) return this.breakGroup()
          } else {
            try {
              const result = await processIncoming(local.group, fromBase64Url(item.data))
              if (result.kind !== 'commit') throw new Error('expected a commit')
              local.group = result.group
              if (result.removedSelf) {
                await this.dropGroup()
                return false
              }
            } catch {
              return this.breakGroup()
            }
            if (item.handover) {
              const before = local.group
              local.group = await this.applyHandover(local.group, item.handover).catch(() => before)
            }
            this.host.epochChanged(this.spaceId)
          }
        }
        local.cursor = item.seq
        await this.saveGroup(local)
      }
      if (page.items.length < LIMITS.messagesPerPage) return true
    }
  }

  private async breakGroup(): Promise<boolean> {
    await this.registerDevice()
    await this.call('POST', '/rejoin').catch(() => undefined)
    return false
  }

  /** Whether a member really joined through an invite or the direct-message secret. */
  private async trusted(m: SpaceMember): Promise<boolean> {
    const item = this.item
    const snap = this.snapshot!
    if (m.memberId === item.memberId) return m.signingKey === item.memberKey.pub
    if (!verifyMemberKeys(m.signingKey, this.spaceId, m.memberId, m.mailboxKey, m.keySig)) {
      return false
    }
    const known = item.ledger[m.memberId]
    if (known) return known === m.signingKey
    if (!m.join) return false
    if (snap.kind === 'dm') {
      return (
        !!item.proofKey &&
        checkJoinProof(
          fromBase64Url(item.proofKey),
          this.spaceId,
          m.memberId,
          m.signingKey,
          m.join.proof,
        )
      )
    }
    const invite = snap.invites.find((i) => i.codeHash === m.join!.invite)
    if (!invite) return false
    try {
      const inviteKey = await openInviteKey(
        item.keys,
        this.spaceId,
        invite.codeHash,
        invite.sealedKey.data,
      )
      return checkJoinProof(
        inviteProofKey(inviteKey),
        this.spaceId,
        m.memberId,
        m.signingKey,
        m.join.proof,
      )
    } catch {
      return false
    }
  }

  /** Adds and removes devices, and hands every remaining device the space keys. */
  private async commitPending(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const local = await this.loadGroup()
      if (!local) return
      const sync = await this.call<SyncResponse>('POST', '/sync')
      if (sync.generation !== local.generation || sync.epoch !== groupEpoch(local.group)) {
        if (!(await this.catchUp())) return
        continue
      }
      const item = this.item
      if (item.keys.length - 1 < sync.keyIndex) return
      const snap = sync.adds.length > 0 ? await this.refresh() : this.snapshot!
      const adds: AddRequest[] = []
      const ledger: Record<string, string> = { ...item.ledger }
      for (const add of sync.adds) {
        const member = snap.members.find((m) => m.memberId === add.memberId && !m.left)
        const device = member?.devices.find((d) => d.mdid === add.mdid && !d.removed)
        if (!member || !device || !(await this.trusted(member))) continue
        const memberKey = item.ledger[member.memberId] ?? member.signingKey
        const certified = verifyDeviceCert(
          memberKey,
          this.spaceId,
          member.memberId,
          device.mdid,
          device.signatureKey,
          device.cert,
        )
        if (!certified) continue
        adds.push({
          memberId: add.memberId,
          mdid: add.mdid,
          keyPackage: add.keyPackage,
          signatureKey: fromBase64Url(device.signatureKey),
        })
        ledger[member.memberId] = memberKey
      }
      const removes = sync.removes.map((r) => r.mdid)
      const rotate = sync.rotationNeeded || removes.length > 0
      if (adds.length === 0 && !rotate) return

      let out
      try {
        out = await commitMembershipChanges(local.group, adds, removes, fromBase64Url)
      } catch {
        const valid: AddRequest[] = []
        for (const add of adds) {
          try {
            await commitMembershipChanges(local.group, [add], [], fromBase64Url)
            valid.push(add)
          } catch {
            // A key package that fails validation; the device stays pending.
          }
        }
        if (valid.length === 0 && !rotate) return
        out = await commitMembershipChanges(local.group, valid, removes, fromBase64Url)
      }
      const keys = item.keys.slice(0, sync.keyIndex + 1)
      if (rotate) keys.push(createSpaceKey())
      const handover = await encryptApplication(
        out.accepted,
        encodeJson(HandoverSchema.parse({ v: 2, t: 'handover', keys, ledger })),
      )
      try {
        const res = await this.call<{ seq: number; epoch: number }>('POST', '/commit', {
          generation: local.generation,
          epoch: groupEpoch(local.group),
          commit: toBase64Url(out.commit),
          ...(out.welcome ? { welcome: toBase64Url(out.welcome) } : {}),
          handover: toBase64Url(handover.data),
          keyIndex: keys.length - 1,
          added: out.added.map((a) => a.mdid),
          removed: out.removed.map((r) => r.mdid),
        })
        await this.saveGroup({
          generation: local.generation,
          cursor: res.seq,
          group: handover.group,
        })
        await this.host.keyring.addSpaceKeys(this.spaceId, keys, ledger)
        this.host.epochChanged(this.spaceId)
        return
      } catch (err) {
        if (!isApiError(err, 'stale_epoch')) throw err
        if (!(await this.catchUp())) return
      }
    }
  }

  private async ensureProfile(): Promise<void> {
    const snap = this.snapshot
    const item = this.item
    if (!snap || item.keys.length === 0) return
    const me = snap.members.find((m) => m.memberId === item.memberId)
    if (!me) return
    const wanted = this.host.displayName()
    const current = me.profile
      ? await openProfile(item.keys, this.spaceId, item.memberId, me.profile).catch(() => null)
      : null
    if (current?.displayName === wanted) return
    await this.setProfile(wanted)
  }

  async setProfile(displayName: string): Promise<void> {
    const item = this.item
    if (item.keys.length === 0) return
    const profile = await sealProfile(item.keys, this.spaceId, item.memberId, {
      v: 2,
      displayName,
    })
    await this.call('PUT', '/profile', { profile })
  }

  // ---------- Messages ----------

  private verifyAuthor(
    m: { memberId: string; mdid: string },
    verify: (key: string) => boolean,
  ): boolean {
    const member = this.snapshot?.members.find((x) => x.memberId === m.memberId)
    const device = member?.devices.find((d) => d.mdid === m.mdid)
    if (!member || !device) return false
    const memberKey = this.item.ledger[m.memberId] ?? member.signingKey
    const checked = [memberKey, m.memberId, m.mdid, device.signatureKey, device.cert].join(' ')
    let certified = this.certified.get(checked)
    if (certified === undefined) {
      certified = verifyDeviceCert(
        memberKey,
        this.spaceId,
        m.memberId,
        m.mdid,
        device.signatureKey,
        device.cert,
      )
      this.certified.set(checked, certified)
    }
    return certified && verify(device.signatureKey)
  }

  private openMessage(keys: string[], channelId: string, m: StoredMessage) {
    const { keyIndex, memberId, mdid, msgId } = m
    return decryptMessage(
      keys,
      { spaceId: this.spaceId, channelId, keyIndex, memberId, mdid, msgId },
      m.data,
    )
  }

  private async decrypt(channelId: string, m: StoredMessage): Promise<ChatMessage> {
    const base: ChatMessage = {
      seq: m.seq,
      msgId: m.msgId,
      memberId: m.memberId,
      mdid: m.mdid,
      ts: m.ts,
      body: '',
      files: [],
      reply: null,
      mentions: [],
      reactions: [],
      rev: 0,
      edited: m.editedTs !== null,
    }
    const keys = this.keys
    const key = `${channelId}:${m.seq}`
    if (m.keyIndex >= keys.length) {
      this.pendingRaw.set(key, { channelId, message: m })
      return { ...base, pending: true }
    }
    this.pendingRaw.delete(key)
    try {
      const opened = await this.openMessage(keys, channelId, m)
      const reactions: Reaction[] = []
      for (const r of m.reactions) {
        const reaction = await this.openReaction(channelId, m, r)
        if (reaction) reactions.push(reaction)
      }
      return {
        ...base,
        body: opened.content.body,
        files: opened.content.files ?? [],
        reply: opened.content.reply ?? null,
        mentions: opened.content.mentions ?? [],
        reactions,
        rev: opened.content.rev,
        unverified: !this.verifyAuthor(m, opened.verify),
      }
    } catch {
      return { ...base, undecryptable: true }
    }
  }

  /** Null if the key is still missing or the reaction is not really from this member. */
  private async openReaction(
    channelId: string,
    target: { seq: number; msgId: string },
    r: StoredReaction,
  ): Promise<Reaction | null> {
    const pending = `${channelId}:${target.seq}:${r.memberId}`
    if (r.keyIndex >= this.keys.length) {
      this.pendingReactions.set(pending, { channelId, seq: target.seq, reaction: r })
      return null
    }
    this.pendingReactions.delete(pending)
    try {
      const { memberId, mdid, keyIndex } = r
      const opened = await openReaction(
        this.keys,
        { spaceId: this.spaceId, channelId, keyIndex, memberId, mdid, msgId: target.msgId },
        r.data,
      )
      if (!this.verifyAuthor(r, opened.verify)) return null
      return { memberId, emojis: [...new Set(opened.content.emojis)] }
    } catch {
      return null
    }
  }

  /** The message as the app shows it now, in the history or as a quote. */
  private shown(channelId: string, seq: number): ChatMessage | undefined {
    const { messages, quoted } = store.get()
    return messages[channelId]?.find((x) => x.seq === seq) ?? quoted[channelId]?.[seq] ?? undefined
  }

  /** Changes a message where it is shown. One that is not loaded stays out of the history. */
  private update(channelId: string, seq: number, change: (m: ChatMessage) => ChatMessage): void {
    store.set((s) => {
      const quote = s.quoted[channelId]?.[seq]
      return {
        messages: {
          ...s.messages,
          [channelId]: (s.messages[channelId] ?? []).map((x) => (x.seq === seq ? change(x) : x)),
        },
        ...(quote
          ? {
              quoted: {
                ...s.quoted,
                [channelId]: { ...s.quoted[channelId], [seq]: change(quote) },
              },
            }
          : {}),
      }
    })
  }

  private setReaction(
    channelId: string,
    seq: number,
    memberId: string,
    reaction: Reaction | null,
  ): void {
    this.update(channelId, seq, (m) => {
      const known = m.reactions.some((r) => r.memberId === memberId)
      const reactions = !reaction
        ? m.reactions.filter((r) => r.memberId !== memberId)
        : known
          ? m.reactions.map((r) => (r.memberId === memberId ? reaction : r))
          : [...m.reactions, reaction]
      return { ...m, reactions }
    })
  }

  private async onReaction(
    channelId: string,
    seq: number,
    memberId: string,
    r: StoredReaction | null,
  ): Promise<void> {
    this.pendingReactions.delete(`${channelId}:${seq}:${memberId}`)
    const target = this.shown(channelId, seq)
    if (!target) return
    const reaction =
      r && r.memberId === memberId ? await this.openReaction(channelId, target, r) : null
    this.setReaction(channelId, seq, memberId, reaction)
  }

  private put(channelId: string, message: ChatMessage): void {
    store.set((s) => {
      const list = (s.messages[channelId] ?? []).filter((x) => x.seq !== message.seq)
      list.push(message)
      return { messages: { ...s.messages, [channelId]: sortMessages(list) } }
    })
  }

  private drop(channelId: string, seq: number): void {
    this.pendingRaw.delete(`${channelId}:${seq}`)
    for (const key of this.pendingReactions.keys()) {
      if (key.startsWith(`${channelId}:${seq}:`)) this.pendingReactions.delete(key)
    }
    store.set((s) => ({
      messages: {
        ...s.messages,
        [channelId]: (s.messages[channelId] ?? []).filter((x) => x.seq !== seq),
      },
      quoted: { ...s.quoted, [channelId]: { ...s.quoted[channelId], [seq]: null } },
    }))
  }

  private setHistory(channelId: string, messages: ChatMessage[], detached: boolean): void {
    store.set((s) => ({
      messages: { ...s.messages, [channelId]: messages },
      detached: { ...s.detached, [channelId]: detached },
    }))
  }

  /** Loads the newest page of a channel, replacing what the app showed before. */
  async loadLatest(channelId: string): Promise<void> {
    // From here on, new messages are added again.
    if (store.get().detached[channelId]) this.setHistory(channelId, [], false)
    const page = await this.call<MessagesPage>('GET', `/c/${channelId}/messages?limit=${PAGE_SIZE}`)
    const list: ChatMessage[] = []
    for (const m of page.messages) list.push(await this.decrypt(channelId, m))
    store.set((s) => {
      // Keep anything that arrived over the socket while the page was loading.
      const newest = list.length ? list[list.length - 1]!.seq : 0
      const live = (s.messages[channelId] ?? []).filter((x) => x.seq > newest)
      return {
        messages: { ...s.messages, [channelId]: sortMessages([...list, ...live]) },
        more: { ...s.more, [channelId]: page.more },
      }
    })
  }

  /**
   * Makes sure that a message is loaded, together with those around it. If the history between
   * it and the loaded part is missing, the surroundings replace that part. Resolves to false if
   * the message does not exist any more.
   */
  async loadAround(channelId: string, seq: number): Promise<boolean> {
    const loaded = () => store.get().messages[channelId] ?? []
    if (loaded().some((m) => m.seq === seq)) return true
    const found = await this.changes.run(async () => {
      const before = seq + 1 + PAGE_SIZE / 2
      const page = await this.call<MessagesPage>(
        'GET',
        `/c/${channelId}/messages?before=${before}&limit=${PAGE_SIZE}`,
      )
      if (!page.messages.some((m) => m.seq === seq)) return false
      const around: ChatMessage[] = []
      for (const m of page.messages) around.push(await this.decrypt(channelId, m))
      const last = around[around.length - 1]!.seq
      const current = loaded()
      const first = current[0]?.seq
      if (first !== undefined && around[0]!.seq < first && last >= first - 1) {
        this.setHistory(
          channelId,
          [...around.filter((m) => m.seq < first), ...current],
          store.get().detached[channelId] ?? false,
        )
      } else {
        this.setHistory(channelId, around, last < page.lastSeq)
      }
      store.set((s) => ({ more: { ...s.more, [channelId]: page.more } }))
      return true
    })
    if (!found && loaded().length === 0) await this.loadLatest(channelId)
    return found
  }

  /** Continues a part of the history that ends before the newest message. */
  loadNewer(channelId: string): Promise<void> {
    // New messages wait until this is done, or one that arrives right now would get lost.
    return this.changes.run(async () => {
      const current = store.get().messages[channelId] ?? []
      const last = current[current.length - 1]?.seq ?? 0
      const page = await this.call<MessagesPage>(
        'GET',
        `/c/${channelId}/messages?after=${last}&limit=${PAGE_SIZE}`,
      )
      const newer: ChatMessage[] = []
      for (const m of page.messages) newer.push(await this.decrypt(channelId, m))
      const complete = page.messages.length < PAGE_SIZE
      this.setHistory(channelId, sortMessages([...current, ...newer]), !complete)
    })
  }

  // ---------- Search ----------

  /** What a search index on this device needs from the server. */
  indexSource(channelId: string): IndexSource {
    return {
      changes: (after) =>
        this.call<ChangesPage>(
          'GET',
          `/c/${channelId}/changes${after === undefined ? '' : `?after=${after}`}`,
        ),
      page: ({ before, after }) =>
        this.call<MessagesPage>(
          'GET',
          `/c/${channelId}/messages?${after === undefined ? `before=${before}` : `after=${after}`}&limit=${LIMITS.messagesPerPage}`,
        ),
      open: async (m) => {
        const keys = this.keys
        if (m.keyIndex >= keys.length) throw new NotReadyError()
        const opened = await this.openMessage(keys, channelId, m).catch(() => null)
        if (!opened) return null
        const { body, mentions, files } = opened.content
        return {
          seq: m.seq,
          memberId: m.memberId,
          ts: m.ts,
          body,
          ...(mentions ? { mentions } : {}),
          ...(files ? { files: files.map((f) => f.name) } : {}),
          ...(this.verifyAuthor(m, opened.verify) ? {} : { unverified: true as const }),
        }
      },
    }
  }

  async loadOlder(channelId: string): Promise<void> {
    const first = store.get().messages[channelId]?.[0]
    if (!first) return this.loadLatest(channelId)
    const page = await this.call<MessagesPage>(
      'GET',
      `/c/${channelId}/messages?before=${first.seq}&limit=${PAGE_SIZE}`,
    )
    const older: ChatMessage[] = []
    for (const m of page.messages) older.push(await this.decrypt(channelId, m))
    store.set((s) => {
      const current = s.messages[channelId] ?? []
      const seen = new Set(current.map((x) => x.seq))
      return {
        messages: {
          ...s.messages,
          [channelId]: sortMessages([...older.filter((x) => !seen.has(x.seq)), ...current]),
        },
        more: { ...s.more, [channelId]: page.more },
      }
    })
  }

  /**
   * Fetches an answered message that the history does not hold yet. The quote always shows the
   * original, never a copy from the answer that its author could have made up.
   */
  async loadQuoted(channelId: string, reply: MessageRef): Promise<void> {
    const key = `${channelId}:${reply.seq}`
    if (this.loadingQuotes.has(key)) return
    this.loadingQuotes.add(key)
    try {
      const page = await this.call<MessagesPage>(
        'GET',
        `/c/${channelId}/messages?before=${reply.seq + 1}&limit=1`,
      )
      const found = page.messages.find((m) => m.seq === reply.seq)
      const message = found ? await this.decrypt(channelId, found) : null
      store.set((s) => ({
        quoted: { ...s.quoted, [channelId]: { ...s.quoted[channelId], [reply.seq]: message } },
      }))
    } finally {
      this.loadingQuotes.delete(key)
    }
  }

  /** Decrypts messages and reactions that arrived before their key did. */
  redecryptPending(): Promise<void> {
    return this.changes.run(async () => {
      for (const { channelId, message } of [...this.pendingRaw.values()]) {
        const opened = await this.decrypt(channelId, message)
        if (!opened.pending) this.update(channelId, opened.seq, () => opened)
      }
      for (const { channelId, seq, reaction } of [...this.pendingReactions.values()]) {
        await this.onReaction(channelId, seq, reaction.memberId, reaction)
      }
    })
  }

  private signer = (message: Uint8Array) => signWithDevice(this.device, message)

  private context(channelId: string, keyIndex: number, msgId: string) {
    return {
      spaceId: this.spaceId,
      channelId,
      keyIndex,
      memberId: this.item.memberId,
      mdid: this.mdid,
      msgId,
    }
  }

  /** The parts of a message that travel only if there are any. */
  private extras(text: MessageDraft, files: Attachment[]) {
    return {
      ...(files.length > 0 ? { files } : {}),
      ...(text.reply ? { reply: text.reply } : {}),
      ...(text.mentions.length > 0 ? { mentions: text.mentions } : {}),
    }
  }

  async send(channelId: string, text: MessageDraft, files: Attachment[] = []): Promise<void> {
    const { body } = text
    const fileIds = files.flatMap((f) => (f.preview ? [f.id, f.preview.id] : [f.id]))
    for (let attempt = 0; attempt < 3; attempt++) {
      const keys = this.keys
      if (keys.length === 0) throw new NotReadyError()
      const keyIndex = keys.length - 1
      const msgId = randomId()
      const data = await encryptMessage(
        keys,
        this.context(channelId, keyIndex, msgId),
        { v: 2, t: 'text', body, rev: 0, ...this.extras(text, files) },
        this.signer,
      )
      try {
        const stored = await this.call<StoredMessage>('POST', `/c/${channelId}/messages`, {
          keyIndex,
          msgId,
          data,
          ...(fileIds.length > 0 ? { files: fileIds } : {}),
        })
        if (store.get().detached[channelId]) return await this.loadLatest(channelId)
        this.put(channelId, {
          seq: stored.seq,
          msgId,
          memberId: this.item.memberId,
          mdid: this.mdid,
          ts: stored.ts,
          body,
          files,
          reply: text.reply,
          mentions: text.mentions,
          // Someone may have reacted before the answer to this request arrived.
          reactions: this.shown(channelId, stored.seq)?.reactions ?? [],
          rev: 0,
          edited: false,
        })
        return
      } catch (err) {
        if (!isApiError(err, 'stale_epoch') && !isApiError(err, 'sync_required')) throw err
        await this.sync()
        if (this.status() !== 'ready' || this.snapshot?.mls.rotationNeeded) {
          throw new NotReadyError()
        }
      }
    }
    throw new NotReadyError()
  }

  async edit(channelId: string, message: ChatMessage, text: MessageDraft): Promise<void> {
    const keys = this.keys
    if (keys.length === 0) throw new NotReadyError()
    const keyIndex = keys.length - 1
    const rev = message.rev + 1
    const data = await encryptMessage(
      keys,
      this.context(channelId, keyIndex, message.msgId),
      { v: 2, t: 'text', body: text.body, rev, ...this.extras(text, message.files) },
      this.signer,
    )
    await this.call('PUT', `/c/${channelId}/messages/${message.seq}`, { keyIndex, data })
    this.update(channelId, message.seq, (m) => ({
      ...m,
      ...text,
      rev,
      edited: true,
      mdid: this.mdid,
    }))
  }

  /** Adds an emoji to this member's reaction to a message, or takes it back. */
  async toggleReaction(channelId: string, message: ChatMessage, emoji: string): Promise<void> {
    const me = this.item.memberId
    const reactions = (this.shown(channelId, message.seq) ?? message).reactions
    const mine = reactions.find((r) => r.memberId === me)?.emojis ?? []
    const emojis = mine.includes(emoji) ? mine.filter((e) => e !== emoji) : [...mine, emoji]
    const path = `/c/${channelId}/messages/${message.seq}/reaction`
    if (emojis.length === 0) {
      await this.call('DELETE', path)
    } else {
      const keys = this.keys
      if (keys.length === 0) throw new NotReadyError()
      const keyIndex = keys.length - 1
      const data = await sealReaction(
        keys,
        this.context(channelId, keyIndex, message.msgId),
        { v: 2, t: 'reaction', emojis },
        this.signer,
      )
      await this.call('PUT', path, { keyIndex, data })
    }
    this.setReaction(
      channelId,
      message.seq,
      me,
      emojis.length > 0 ? { memberId: me, emojis } : null,
    )
  }

  async deleteMessage(channelId: string, message: ChatMessage): Promise<void> {
    await this.call('DELETE', `/c/${channelId}/messages/${message.seq}`)
    this.drop(channelId, message.seq)
  }

  // ---------- Files ----------

  /** Encrypts and stores files. They become visible to others with the message that names them. */
  async upload(
    channelId: string,
    files: PreparedFile[],
    onProgress: (share: number) => void,
    signal: AbortSignal,
  ): Promise<Attachment[]> {
    const contents = files.flatMap((f) =>
      f.preview ? [f.content, f.preview.content] : [f.content],
    )
    const total = contents.reduce((sum, c) => sum + sealedFileSize(c.length), 0)
    let done = 0
    const store = (content: Uint8Array) =>
      this.uploadFile(channelId, content, signal, (bytes) => {
        done += bytes
        onProgress(done / total)
      })
    const uploaded: Attachment[] = []
    try {
      for (const { name, type, width, height, content, preview } of files) {
        const attachment: Attachment = {
          ...(await store(content)),
          name,
          type,
          ...(width && height ? { width, height } : {}),
        }
        uploaded.push(attachment)
        if (preview) {
          attachment.preview = { ...(await store(preview.content)), type: preview.type }
        }
      }
    } catch (err) {
      void this.discard(channelId, uploaded)
      throw err
    }
    return uploaded
  }

  private async uploadFile(
    channelId: string,
    content: Uint8Array,
    signal: AbortSignal,
    onChunk: (bytes: number) => void,
  ): Promise<FileRef> {
    const place = { spaceId: this.spaceId, channelId }
    const ref = await createFileRef(randomId(), content)
    const size = sealedFileSize(ref.size)
    const path = `/c/${channelId}/files`
    signal.throwIfAborted()
    await this.call('POST', path, { id: ref.id, size })
    try {
      for (let n = 0; n < fileChunkCount(size); n++) {
        const chunk = await sealFileChunk(place, ref, content, n)
        for (let attempt = 1; ; attempt++) {
          signal.throwIfAborted()
          try {
            await this.call('PUT', `${path}/${ref.id}/${n}`, chunk)
            break
          } catch (err) {
            if (!isApiError(err, 'network') || attempt === CHUNK_ATTEMPTS) throw err
            await new Promise((r) => setTimeout(r, attempt * 1000))
          }
        }
        onChunk(fileChunkLength(size, n))
      }
      signal.throwIfAborted()
    } catch (err) {
      void this.discard(channelId, [ref])
      throw err
    }
    return ref
  }

  /** Deletes uploads that will not be sent. The server drops forgotten ones after a day. */
  async discard(channelId: string, files: (FileRef & { preview?: FileRef | undefined })[]) {
    const ids = files.flatMap((f) => (f.preview ? [f.id, f.preview.id] : [f.id]))
    await Promise.allSettled(ids.map((id) => this.call('DELETE', `/c/${channelId}/files/${id}`)))
  }

  download(channelId: string, ref: FileRef): Promise<Uint8Array> {
    return openFile({ spaceId: this.spaceId, channelId }, ref, (n) =>
      this.call<Uint8Array>('GET', `/c/${channelId}/files/${ref.id}/${n}`, undefined, true),
    )
  }

  // ---------- Realtime ----------

  private async onMessage(channelId: string, stored: StoredMessage): Promise<void> {
    const message = await this.decrypt(channelId, stored)
    // The gap to the newest message has to be loaded first.
    if (!store.get().detached[channelId]) this.put(channelId, message)
    const me = this.item.memberId
    if (stored.memberId === me || this.host.activeChannel() === channelId) return
    const answered = message.reply && this.shown(channelId, message.reply.seq)
    const forMe =
      message.mentions.includes(me) ||
      (!!answered && answered.memberId === me && answered.msgId === message.reply?.msgId)
    store.set((s) => ({
      unread: { ...s.unread, [channelId]: (s.unread[channelId] ?? 0) + 1 },
      ...(forMe ? { mentioned: { ...s.mentioned, [channelId]: true } } : {}),
    }))
  }

  private async onTyping(memberId: string, data: string): Promise<void> {
    if (!store.get().share.typing || memberId === this.item.memberId) return
    const notice = await openTyping(this.keys, this.spaceId, memberId, data).catch(() => null)
    if (!notice || Math.abs(Date.now() - notice.at) > TYPING_MAX_AGE_MS) return
    const channel = this.snapshot?.channels.find((c) => c.id === notice.channelId)
    if (channel?.kind !== 'text') return
    showTyping(notice.channelId, memberId)
  }

  /** Seals a notice that this person is typing in a channel, or null without a key. */
  sealTyping(channelId: string): Promise<string> | null {
    if (this.status() !== 'ready') return null
    return sealTyping(this.keys, this.spaceId, this.item.memberId, { channelId, at: Date.now() })
  }

  async onEvent(event: SpaceEvent): Promise<void> {
    switch (event.type) {
      case 'message':
        stopTyping(event.channelId, event.message.memberId)
        await this.changes.run(() => this.onMessage(event.channelId, event.message))
        this.host.changed(this.spaceId, event.channelId)
        break
      case 'message_updated':
        await this.changes.run(async () => {
          const message = await this.decrypt(event.channelId, event.message)
          this.update(event.channelId, message.seq, () => message)
        })
        this.host.changed(this.spaceId, event.channelId)
        break
      case 'reaction':
        await this.changes.run(() =>
          this.onReaction(event.channelId, event.seq, event.memberId, event.reaction),
        )
        break
      case 'message_deleted':
        await this.changes.run(async () => this.drop(event.channelId, event.seq))
        this.host.changed(this.spaceId, event.channelId)
        break
      case 'space_changed':
        await this.refresh()
        this.host.changed(this.spaceId)
        break
      case 'handshake':
      case 'sync':
      case 'welcome':
        await this.sync()
        break
      case 'mailbox':
        this.host.mailbox(this.spaceId)
        break
      case 'call':
        store.set((s) => {
          const calls = Object.fromEntries(
            Object.entries(s.calls).filter(([k]) => k !== event.channelId),
          )
          if (event.participants.length > 0) calls[event.channelId] = event.participants
          return { calls }
        })
        break
      case 'space_removed':
        this.host.removed(this.spaceId)
        break
      case 'presence':
        if (!store.get().share.online) break
        store.set((s) => ({
          presence: {
            ...s.presence,
            [this.spaceId]: Object.fromEntries(event.members.map((m) => [m.memberId, m.active])),
          },
        }))
        break
      case 'typing':
        await this.onTyping(event.memberId, event.data)
        break
      case 'hello': {
        // After a lost connection the open channel may have missed messages.
        const active = this.host.activeChannel()
        if (
          this.connected &&
          active &&
          !store.get().detached[active] &&
          this.snapshot?.channels.some((c) => c.id === active)
        ) {
          await this.loadLatest(active)
        }
        this.connected = true
        break
      }
    }
  }

  // ---------- Notifications ----------

  /** Tells the space where this device receives pushes, if it does not know already. */
  async updatePush(keys: PushKeys | null): Promise<void> {
    const registered = this.snapshot?.push
    if (registered === undefined || this.stopped) return
    const slot = `push:${this.spaceId}`
    const known = await this.host.db.get<string>(slot)
    if (!keys) {
      if (!registered && known === null) return
      await this.call('DELETE', '/push')
      await this.host.db.delete(slot)
    } else {
      if (registered && known === keys.endpoint) return
      await this.call('PUT', '/push', keys)
      await this.host.db.put(slot, keys.endpoint)
    }
    if (this.snapshot) this.snapshot.push = keys !== null
  }

  /** Mutes a channel, or the whole space with an empty id, on all devices of the account. */
  async setMuted(channelId: string, muted: boolean): Promise<void> {
    await this.call('PUT', '/mute', { channelId, muted })
    await this.refresh()
  }

  // ---------- Calls ----------

  async callKey(
    channelId: string,
    mdid: string,
  ): Promise<{ key: Uint8Array; epoch: number } | null> {
    const local = await this.loadGroup()
    if (!local) return null
    return {
      key: await exportCallKey(local.group, channelId, mdid),
      epoch: groupEpoch(local.group),
    }
  }

  // ---------- Mailbox ----------

  async readMailbox(): Promise<{ id: number; invite: DmInvite }[]> {
    const { items } = await this.call<{ items: MailboxItem[] }>('GET', '/mailbox')
    if (items.length === 0) return []
    const snap = this.snapshot ?? (await this.refresh())
    const item = this.item
    const out: { id: number; invite: DmInvite }[] = []
    for (const entry of items) {
      try {
        const opened = await openMailbox(
          { spaceId: this.spaceId, to: item.memberId },
          item.mailboxKey.priv,
          entry.data,
        )
        const sender = snap.members.find((m) => m.memberId === opened.invite.from && !m.left)
        const key = sender ? (item.ledger[sender.memberId] ?? sender.signingKey) : null
        if (!key || !opened.verify(key)) throw new Error('unverified mailbox item')
        out.push({ id: entry.id, invite: opened.invite })
      } catch {
        await this.call('DELETE', `/mailbox/${entry.id}`).catch(() => undefined)
      }
    }
    return out
  }

  // ---------- Invites ----------

  /** Creates an invite and returns the secret for the link fragment. */
  async createInvite(
    name: string,
    ttlSeconds: number,
  ): Promise<{ secret: string; expiresAt: number }> {
    const keys = this.keys
    if (keys.length === 0) throw new NotReadyError()
    const secret = createInviteSecret()
    const parts = inviteParts(secret)
    const preview = await sealInvitePreview(parts.key, this.spaceId, { v: 2, name })
    const sealedKey = await sealInviteKey(keys, this.spaceId, parts.codeHash, parts.key)
    const res = await this.call<{ expiresAt: number }>('POST', '/invites', {
      codeHash: parts.codeHash,
      ttlSeconds,
      preview,
      sealedKey,
    })
    return { secret, expiresAt: res.expiresAt }
  }

  // ---------- Administration ----------

  async rename(name: string): Promise<void> {
    await this.call('PATCH', '', { name: await sealSpaceName(this.keys, this.spaceId, name) })
    await this.refresh()
  }

  async createChannel(kind: 'text' | 'voice', name: string): Promise<string> {
    const id = randomId()
    await this.call('POST', '/channels', {
      id,
      kind,
      name: await sealChannelName(this.keys, this.spaceId, id, name),
    })
    await this.refresh()
    return id
  }

  async renameChannel(channelId: string, name: string): Promise<void> {
    await this.call('PATCH', `/channels/${channelId}`, {
      name: await sealChannelName(this.keys, this.spaceId, channelId, name),
    })
    await this.refresh()
  }

  async deleteChannel(channelId: string): Promise<void> {
    await this.call('DELETE', `/channels/${channelId}`)
    await this.refresh()
  }

  async setRole(memberId: string, role: Exclude<Role, 'owner'>): Promise<void> {
    await this.call('PATCH', `/members/${memberId}`, { role })
    await this.refresh()
  }

  async kick(memberId: string): Promise<void> {
    await this.call('DELETE', `/members/${memberId}`)
    await this.refresh()
    void this.sync()
  }

  async resetGroup(ciphersuite: CiphersuiteName): Promise<void> {
    await this.call('POST', '/reset', { ciphersuite })
    await this.sync()
  }

  /** Pseudonyms of this member's devices that are not, or no longer, devices of the account. */
  strangers(deviceIds: string[]): string[] {
    const known = new Set(deviceIds.map((id) => deriveMdid(this.host.seed(), this.spaceId, id)))
    const me = this.snapshot?.members.find((m) => m.memberId === this.item.memberId)
    return (me?.devices ?? []).filter((d) => !d.removed && !known.has(d.mdid)).map((d) => d.mdid)
  }

  async removeDevice(mdid: string): Promise<void> {
    await this.call('DELETE', `/devices/${mdid}`).catch((err: unknown) => {
      if (!isApiError(err, 'not_found')) throw err
    })
  }

  /**
   * Replaces the member secret, so a removed device can no longer sign in to the space. The
   * keyring holds both until the server has the new one. If another device was faster, its
   * secret stays.
   */
  async rotateSecret(): Promise<void> {
    this.token = null
    await this.getToken()
    const old = this.secret!
    const secret = randomKey()
    const change = (edit: (secrets: string[]) => string[]) =>
      this.host.keyring.updateSpace(this.spaceId, (cur) =>
        cur ? { ...cur, secrets: edit(cur.secrets) } : null,
      )
    await change((s) => [secret, ...s.filter((x) => x !== old).slice(0, 2), old])
    try {
      await this.call('PUT', '/secret', { from: hashSecret(old), secretHash: hashSecret(secret) })
    } catch (err) {
      if (!isApiError(err, 'conflict')) throw err
      await change((s) => s.filter((x) => x !== secret))
      return
    }
    this.token = null
    await change((s) => s.filter((x) => x !== old))
  }
}
