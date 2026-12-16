import { fromBase64Url, toBase64Url } from '@exedra/protocol'
import { createStorageKey, openRecord, sealRecord } from '@exedra/crypto'

const DB_NAME = 'exedra'
const DB_VERSION = 1

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys')
      if (!db.objectStoreNames.contains('records')) db.createObjectStore('records')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) return { $b: toBase64Url(value) }
  return value
}

function reviver(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === 'object' &&
    '$b' in value &&
    typeof (value as { $b: unknown }).$b === 'string'
  ) {
    return fromBase64Url((value as { $b: string }).$b)
  }
  return value
}

/**
 * Local storage for keys, group state and message history. Every record is encrypted with a
 * non-extractable AES-GCM key that never leaves this browser profile.
 */
export class SecureStore {
  private readonly db: IDBDatabase
  private readonly key: CryptoKey

  private constructor(db: IDBDatabase, key: CryptoKey) {
    this.db = db
    this.key = key
  }

  static async open(): Promise<SecureStore> {
    const db = await openDb()
    const tx = db.transaction('keys', 'readonly')
    let key = (await promisify(tx.objectStore('keys').get('storage'))) as CryptoKey | undefined
    if (!key) {
      key = await createStorageKey()
      const wtx = db.transaction('keys', 'readwrite')
      await promisify(wtx.objectStore('keys').put(key, 'storage'))
    }
    return new SecureStore(db, key)
  }

  async getBytes(slot: string): Promise<Uint8Array | null> {
    const tx = this.db.transaction('records', 'readonly')
    const sealed = (await promisify(tx.objectStore('records').get(slot))) as Uint8Array | undefined
    if (!sealed) return null
    return openRecord(this.key, slot, sealed)
  }

  async putBytes(slot: string, bytes: Uint8Array): Promise<void> {
    const sealed = await sealRecord(this.key, slot, bytes)
    const tx = this.db.transaction('records', 'readwrite')
    await promisify(tx.objectStore('records').put(sealed, slot))
  }

  async get<T>(slot: string): Promise<T | null> {
    const bytes = await this.getBytes(slot)
    if (!bytes) return null
    return JSON.parse(new TextDecoder().decode(bytes), reviver) as T
  }

  async put(slot: string, value: unknown): Promise<void> {
    await this.putBytes(slot, new TextEncoder().encode(JSON.stringify(value, replacer)))
  }

  async delete(slot: string): Promise<void> {
    const tx = this.db.transaction('records', 'readwrite')
    await promisify(tx.objectStore('records').delete(slot))
  }

  async list<T>(prefix: string, options: { reverse?: boolean; limit?: number } = {}): Promise<T[]> {
    const tx = this.db.transaction('records', 'readonly')
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`)
    const out: { slot: string; sealed: Uint8Array }[] = []
    await new Promise<void>((resolve, reject) => {
      const req = tx.objectStore('records').openCursor(range, options.reverse ? 'prev' : 'next')
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor || (options.limit !== undefined && out.length >= options.limit))
          return resolve()
        out.push({ slot: String(cursor.key), sealed: cursor.value as Uint8Array })
        cursor.continue()
      }
      req.onerror = () => reject(req.error)
    })
    const values: T[] = []
    for (const { slot, sealed } of out) {
      const bytes = await openRecord(this.key, slot, sealed)
      values.push(JSON.parse(new TextDecoder().decode(bytes), reviver) as T)
    }
    return values
  }

  async deletePrefix(prefix: string): Promise<void> {
    const tx = this.db.transaction('records', 'readwrite')
    await promisify(tx.objectStore('records').delete(IDBKeyRange.bound(prefix, `${prefix}￿`)))
  }

  /** Removes every local record and the storage key itself. */
  async wipe(): Promise<void> {
    const tx = this.db.transaction(['records', 'keys'], 'readwrite')
    await promisify(tx.objectStore('records').clear())
    await promisify(tx.objectStore('keys').clear())
    this.db.close()
  }
}
