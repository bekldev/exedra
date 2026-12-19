import { toBase64Url, utf8 } from '@exedra/protocol'
import type { SqlStorage, SqlValue } from './ports.ts'

export async function sha256(text: string | Uint8Array): Promise<string> {
  const bytes = typeof text === 'string' ? utf8(text) : text
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return toBase64Url(new Uint8Array(digest))
}

export function migrate(sql: SqlStorage, statements: string[]): void {
  for (const statement of statements) sql.exec(statement)
}

export function one<T>(rows: T[]): T | undefined {
  return rows[0]
}

export function asNumber(v: SqlValue | undefined): number {
  return typeof v === 'number' ? v : Number(v ?? 0)
}

export function asString(v: SqlValue | undefined): string {
  return typeof v === 'string' ? v : String(v ?? '')
}

export function asBytes(v: SqlValue | undefined): Uint8Array {
  if (v instanceof Uint8Array) return v
  throw new Error('expected binary column')
}

/** Day number since the epoch. Activity is stored at day granularity to keep less metadata. */
export function dayOf(ms: number): number {
  return Math.floor(ms / 86_400_000)
}

/** Simple token bucket kept in memory. Losing it on restart only resets the limit. */
export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>()
  private readonly capacity: number
  private readonly refillPerSecond: number

  constructor(capacity: number, refillPerSecond: number) {
    this.capacity = capacity
    this.refillPerSecond = refillPerSecond
  }

  /** Whether `cost` tokens are available, without taking them. */
  has(key: string, now: number, cost = 1): boolean {
    const b = this.buckets.get(key)
    if (!b) return this.capacity >= cost
    return Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.refillPerSecond) >= cost
  }

  take(key: string, now: number, cost = 1): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: now }
    const tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.refillPerSecond)
    if (tokens < cost) {
      this.buckets.set(key, { tokens, at: now })
      return false
    }
    this.buckets.set(key, { tokens: tokens - cost, at: now })
    if (this.buckets.size > 10_000) this.buckets.clear()
    return true
  }
}
