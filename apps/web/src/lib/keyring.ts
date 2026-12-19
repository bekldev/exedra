import {
  type KeyringItem,
  KeyringRoot as KeyringRootSchema,
  type KeyringRoot,
  KeyringSpace as KeyringSpaceSchema,
  type KeyringSpace,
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

/**
 * The account's encrypted keyring on the server: one root item with account-wide secrets and one
 * item per space. Items are sealed with the account key, and their ids are keyed hashes, so the
 * server learns neither which spaces an account belongs to nor anything inside the items.
 */
export class Keyring {
  readonly keys: AccountKeys
  private root: Entry<KeyringRoot> | null = null
  private readonly spaces = new Map<string, Entry<KeyringSpace>>()
  private readonly listeners = new Set<() => void>()

  private constructor(accountKey: Uint8Array) {
    this.keys = accountKeys(accountKey)
  }

  static async load(accountKey: Uint8Array): Promise<Keyring> {
    const ring = new Keyring(accountKey)
    await ring.reload()
    return ring
  }

  get rootId(): string {
    return this.keys.itemId('root')
  }

  spaceItemId(spaceId: string): string {
    return this.keys.itemId(`space:${spaceId}`)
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

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    this.listeners.forEach((l) => l())
  }

  /** Reads every item again. Items this device cannot open are skipped. */
  async reload(): Promise<void> {
    const { items } = await api.get<{ items: KeyringItem[] }>('/keyring')
    let root: Entry<KeyringRoot> | null = null
    const spaces = new Map<string, Entry<KeyringSpace>>()
    for (const item of items) {
      try {
        const bytes = await this.keys.openItem(item.id, item.data)
        if (item.id === this.rootId) {
          root = { version: item.version, value: decodeJson(KeyringRootSchema, bytes) }
          continue
        }
        const space = decodeJson(KeyringSpaceSchema, bytes)
        if (this.spaceItemId(space.spaceId) !== item.id) continue
        spaces.set(space.spaceId, { version: item.version, value: space })
      } catch {
        // Not ours or damaged: leave it alone.
      }
    }
    this.root = root
    this.spaces.clear()
    for (const [k, v] of spaces) this.spaces.set(k, v)
    this.emit()
  }

  private async write(id: string, version: number, value: unknown): Promise<number> {
    const data = await this.keys.sealItem(id, encodeJson(value))
    const res = await api.put<{ version: number }>(`/keyring/${encodeURIComponent(id)}`, {
      version,
      data,
    })
    return res.version
  }

  /** Applies a change to the root item, retrying against the newest version on conflicts. */
  async updateRoot(change: (root: KeyringRoot) => KeyringRoot): Promise<KeyringRoot> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = this.root
      if (!current) throw new Error('keyring has no root item')
      const next = KeyringRootSchema.parse(change(current.value))
      try {
        const version = await this.write(this.rootId, current.version, next)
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
    const id = this.spaceItemId(spaceId)
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = this.spaces.get(spaceId) ?? null
      const next = change(current?.value ?? null)
      if (next === null) {
        if (current) await api.del(`/keyring/${encodeURIComponent(id)}`).catch(() => undefined)
        this.spaces.delete(spaceId)
        this.emit()
        return null
      }
      const parsed = KeyringSpaceSchema.parse(next)
      try {
        const version = await this.write(id, current?.version ?? 0, parsed)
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
