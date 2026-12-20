import type { ActorEnv } from '../actor.ts'
import { asNumber, migrate, one } from '../util.ts'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, bytes INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stored (id INTEGER PRIMARY KEY CHECK (id = 0), bytes INTEGER NOT NULL)`,
]

/** Global counters: the estimated media egress of the current month and the stored files. */
export class UsageActor {
  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
    migrate(env.sql, SCHEMA)
  }

  private month(): string {
    return new Date(this.env.clock.now()).toISOString().slice(0, 7)
  }

  private bytes(month: string): number {
    return asNumber(one(this.env.sql.exec(`SELECT bytes FROM usage WHERE month = ?`, month))?.bytes)
  }

  add(input: { bytes: number }): { bytes: number; exceeded: boolean } {
    const month = this.month()
    this.env.sql.exec(`DELETE FROM usage WHERE month < ?`, month)
    this.env.sql.exec(
      `INSERT INTO usage (month, bytes) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET bytes = bytes + excluded.bytes`,
      month,
      Math.max(0, Math.floor(input.bytes)),
    )
    const bytes = this.bytes(month)
    return { bytes, exceeded: bytes >= this.env.config.monthlyMediaBudgetBytes }
  }

  status(): { bytes: number; exceeded: boolean } {
    const bytes = this.bytes(this.month())
    return { bytes, exceeded: bytes >= this.env.config.monthlyMediaBudgetBytes }
  }

  private stored(): number {
    return asNumber(one(this.env.sql.exec(`SELECT bytes FROM stored`))?.bytes)
  }

  private setStored(bytes: number): void {
    this.env.sql.exec(`INSERT OR REPLACE INTO stored (id, bytes) VALUES (0, ?)`, bytes)
  }

  /** Sets room aside for a file, or returns false when the server has none left. */
  reserveStorage(input: { bytes: number }): boolean {
    const bytes = this.stored() + input.bytes
    if (bytes > this.env.config.fileStorageBytes) return false
    this.setStored(bytes)
    return true
  }

  releaseStorage(input: { bytes: number }): void {
    this.setStored(Math.max(0, this.stored() - input.bytes))
  }
}
