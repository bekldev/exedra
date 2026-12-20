import {
  KeyringEntry,
  type KeyringItem,
  KeyringRoot as KeyringRootSchema,
  type KeyringRoot,
  KeyringSpace as KeyringSpaceSchema,
  type KeyringSpace,
  type KeyringUnlock,
  type RenewKeyRequest,
  type UnlockKind,
  decodeJson,
  encodeJson,
} from '@exedra/protocol'
import { type AccountKeys, accountKeys } from '@exedra/crypto'
import { api, isApiError } from './api.ts'

interface Entry<T> {
  version: number
  value: T
}

/** Index-wise union of two key lists; where both have a key, the first list wins. */
export function mergeKeys(preferred: string[], other: string[]): string[] {
  const out = [...preferred]
  for (let i = 0; i < other.length; i++) if (out[i] === undefined) out[i] = other[i]!
  // A gap would shift indexes, so keep only the contiguous prefix.
  const gap = out.findIndex((k) => k === undefined)
  return gap === -1 ? out : out.slice(0, gap)
}

const MAX_ATTEMPTS = 5

function replace<K, V>(target: Map<K, V>, source: Map<K, V>): void {
  target.clear()
  for (const [k, v] of source) target.set(k, v)
}

/**
 * The account's encrypted keyring on the server: one root item with account-wide secrets and one
 * item per space. Items are sealed with the account key, and their ids are keyed hashes, so the
 * server learns neither which spaces an account belongs to nor anything inside the items.
 *
 * Another device may renew the account key at any time. Every write names the key it was sealed
 * with; the server refuses outdated ones, and `catchUp` then brings this keyring the new key.
 */
export class Keyring {
  private current: { epoch: number; keys: AccountKeys }
  private readonly catchUp: () => Promise<void>
  /** Versions of all items on the server, including any this device cannot open. */
  private versions = new Map<string, number>()
  private readonly unlocks = new Map<string, Entry<KeyringUnlock>>()
  private root: Entry<KeyringRoot> | null = null
  private readonly spaces = new Map<string, Entry<KeyringSpace>>()
  private readonly listeners = new Set<() => void>()

  constructor(accountKey: Uint8Array, epoch: number, catchUp: () => Promise<void>) {
    this.current = { epoch, keys: accountKeys(accountKey) }
    this.catchUp = catchUp
  }

  get keys(): AccountKeys {
    return this.current.keys
  }

  get epoch(): number {
    return this.current.epoch
  }

  /** Switches to a renewed account key. The items have to be reloaded afterwards. */
  setKey(accountKey: Uint8Array, epoch: number): void {
    this.current = { epoch, keys: accountKeys(accountKey) }
  }

  getRoot(): KeyringRoot {
    if (!this.root) throw new Error('keyring has no root item')
    return this.root.value
  }

  getSpace(spaceId: string): KeyringSpace | null {
    return this.spaces.get(spaceId)?.value ?? null
  }

  listSpaces(): KeyringSpace[] {
    return [...this.spaces.values()].map((e) => e.value)
  }

  getUnlock(name: string): KeyringUnlock | null {
    return this.unlocks.get(name)?.value ?? null
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    this.listeners.forEach((l) => l())
  }

  /** Reads every item again. Items this device cannot open are skipped. */
  async reload(): Promise<void> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = this.current
      const { epoch, items } = await api.get<{ epoch: number; items: KeyringItem[] }>('/keyring')
      if (epoch !== current.epoch) {
        if (this.current === current) await this.catchUp()
        continue
      }
      let root: Entry<KeyringRoot> | null = null
      const spaces = new Map<string, Entry<KeyringSpace>>()
      const unlocks = new Map<string, Entry<KeyringUnlock>>()
      const { keys } = current
      for (const { id, version, data } of items) {
        try {
          const bytes = await keys.openItem(id, data)
          if (id === keys.itemId('root')) {
            root = { version, value: decodeJson(KeyringRootSchema, bytes) }
            continue
          }
          const item = decodeJson(KeyringEntry, bytes)
          if (item.t === 'space' && id === keys.itemId(`space:${item.spaceId}`)) {
            spaces.set(item.spaceId, { version, value: item })
          } else if (item.t === 'unlock' && id === keys.itemId(`unlock:${item.name}`)) {
            unlocks.set(item.name, { version, value: item })
          }
        } catch {
          // Not ours or damaged: leave it alone.
        }
      }
      if (this.current !== current) continue
      this.root = root
      replace(this.spaces, spaces)
      replace(this.unlocks, unlocks)
      this.versions = new Map(items.map((i) => [i.id, i.version]))
      this.emit()
      return
    }
    throw new Error('keyring busy')
  }

  private async write(name: string, version: number, value: unknown): Promise<number> {
    const { epoch, keys } = this.current
    const id = keys.itemId(name)
    const data = await keys.sealItem(id, encodeJson(value))
    const res = await api.put<{ version: number }>(`/keyring/${encodeURIComponent(id)}`, {
      epoch,
      version,
      data,
    })
    return res.version
  }

  private async remove(name: string): Promise<void> {
    const { epoch, keys } = this.current
    await api.del(`/keyring/${encodeURIComponent(keys.itemId(name))}?epoch=${epoch}`)
  }

  /** Applies a change to the root item, retrying against the newest version on conflicts. */
  async updateRoot(change: (root: KeyringRoot) => KeyringRoot): Promise<KeyringRoot> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = this.root
      if (!current) throw new Error('keyring has no root item')
      const next = KeyringRootSchema.parse(change(current.value))
      try {
        const version = await this.write('root', current.version, next)
        this.root = { version, value: next }
        this.emit()
        return next
      } catch (err) {
        if (!isApiError(err, 'conflict')) throw err
        await this.reload()
      }
    }
    throw new Error('keyring busy')
  }

  /**
   * Applies a change to a space item. The change sees the newest stored version, so concurrent
   * devices merge instead of overwriting each other. Returning null deletes the item.
   */
  async updateSpace(
    spaceId: string,
    change: (current: KeyringSpace | null) => KeyringSpace | null,
  ): Promise<KeyringSpace | null> {
    const name = `space:${spaceId}`
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = this.spaces.get(spaceId) ?? null
      const next = change(current?.value ?? null)
      if (next === null) {
        try {
          if (current) await this.remove(name)
        } catch (err) {
          if (isApiError(err, 'conflict')) {
            await this.reload()
            continue
          }
        }
        this.spaces.delete(spaceId)
        this.emit()
        return null
      }
      const parsed = KeyringSpaceSchema.parse(next)
      try {
        const version = await this.write(name, current?.version ?? 0, parsed)
        this.spaces.set(spaceId, { version, value: parsed })
        this.emit()
        return parsed
      } catch (err) {
        if (!isApiError(err, 'conflict')) throw err
        await this.reload()
      }
    }
    throw new Error('keyring busy')
  }

  /**
   * Stores a way to unlock the account key. `seal` makes the copy for the server; it runs again
   * if another device renews the account key in the meantime.
   */
  async putUnlock(
    kind: UnlockKind,
    value: KeyringUnlock,
    seal: (epoch: number) => Promise<string>,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { epoch, keys } = this.current
      const id = keys.itemId(`unlock:${value.name}`)
      const version = this.unlocks.get(value.name)?.version ?? 0
      try {
        const res = await api.put<{ version: number }>(`/unlock/${kind}`, {
          epoch,
          data: await seal(epoch),
          item: { id, version, data: await keys.sealItem(id, encodeJson(value)) },
        })
        this.unlocks.set(value.name, { version: res.version, value })
        return
      } catch (err) {
        if (!isApiError(err, 'conflict')) throw err
        await this.reload()
      }
    }
    throw new Error('keyring busy')
  }

  async removeUnlock(name: string): Promise<void> {
    if (!this.unlocks.has(name)) return
    await this.remove(`unlock:${name}`)
    this.unlocks.delete(name)
  }

  /** The whole keyring as last loaded, sealed with another account key. */
  async sealedWith(
    keys: AccountKeys,
    keepUnlock: (item: KeyringUnlock) => boolean,
  ): Promise<{ request: Pick<RenewKeyRequest, 'seen' | 'items'>; unlocks: KeyringUnlock[] }> {
    const unlocks = [...this.unlocks.values()].map((e) => e.value).filter(keepUnlock)
    const named: [string, unknown][] = [
      ['root', this.getRoot()],
      ...this.listSpaces().map((s): [string, unknown] => [`space:${s.spaceId}`, s]),
      ...unlocks.map((u): [string, unknown] => [`unlock:${u.name}`, u]),
    ]
    const seen = [...this.versions].map(([id, version]) => ({ id, version }))
    const items = await Promise.all(
      named.map(async ([name, value]) => {
        const id = keys.itemId(name)
        return { id, data: await keys.sealItem(id, encodeJson(value)) }
      }),
    )
    return { request: { seen, items }, unlocks }
  }

  /**
   * Adds space keys and member keys from a handover or an accepted commit. Those come from the
   * group's ordered log, so their keys take precedence over anything this device had stored.
   */
  async addSpaceKeys(
    spaceId: string,
    keys: string[],
    ledger: Record<string, string>,
  ): Promise<KeyringSpace | null> {
    const existing = this.getSpace(spaceId)
    if (!existing) return null
    const sameKeys =
      keys.every((k, i) => existing.keys[i] === k) && existing.keys.length >= keys.length
    const newLedger = Object.entries(ledger).some(([k, v]) => existing.ledger[k] !== v)
    if (sameKeys && !newLedger) return existing
    return this.updateSpace(spaceId, (current) =>
      current
        ? {
            ...current,
            keys: mergeKeys(keys, current.keys),
            ledger: { ...ledger, ...current.ledger },
          }
        : null,
    )
  }
}
