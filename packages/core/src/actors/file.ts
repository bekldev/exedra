import { ErrorCode, fileChunkCount, fileChunkLength } from '@exedra/protocol'
import type { ActorEnv } from '../actor.ts'
import { fail } from '../errors.ts'
import { asBytes, asNumber, migrate, one } from '../util.ts'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS file (id INTEGER PRIMARY KEY CHECK (id = 0), size INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS chunks (n INTEGER PRIMARY KEY, data BLOB NOT NULL)`,
]

/**
 * One actor per encrypted file. It only keeps the chunks. The channel actor knows whose file it
 * is and decides who may write, read and delete it.
 */
export class FileActor {
  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
    migrate(env.sql, SCHEMA)
  }

  private size(): number {
    const row = one(this.env.sql.exec(`SELECT size FROM file`))
    if (!row) fail(ErrorCode.notFound)
    return asNumber(row.size)
  }

  setup(input: { size: number }): void {
    if (one(this.env.sql.exec(`SELECT 1 FROM file`))) fail(ErrorCode.conflict)
    this.env.sql.exec(`INSERT INTO file (id, size) VALUES (0, ?)`, input.size)
  }

  /** Writing a chunk again is fine, so an interrupted upload can repeat it. */
  put(input: { n: number; data: Uint8Array }): void {
    const expected = fileChunkLength(this.size(), input.n)
    if (expected === 0 || input.data.length !== expected) fail(ErrorCode.badRequest)
    this.env.sql.exec(`INSERT OR REPLACE INTO chunks (n, data) VALUES (?, ?)`, input.n, input.data)
  }

  complete(): boolean {
    const count = one(this.env.sql.exec(`SELECT COUNT(*) AS c FROM chunks`))
    return asNumber(count?.c) === fileChunkCount(this.size())
  }

  get(input: { n: number }): Uint8Array {
    const row = one(this.env.sql.exec(`SELECT data FROM chunks WHERE n = ?`, input.n))
    if (!row) fail(ErrorCode.notFound)
    return asBytes(row.data)
  }

  async destroy(): Promise<void> {
    await this.env.sql.deleteAll()
  }
}
