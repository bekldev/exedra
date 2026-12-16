import type { ActorEnv } from '../actor.ts'
import { asNumber, migrate, one } from '../util.ts'

const SCHEMA = [`CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, bytes INTEGER NOT NULL)`]

/** Global counter for the estimated media egress of the current month. */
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
}
