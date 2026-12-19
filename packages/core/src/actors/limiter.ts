import type { ActorEnv } from '../actor.ts'
import { TokenBuckets } from '../util.ts'

/**
 * Rate limit for requests without a session, keyed by a hash of the network prefix. The state
 * lives only in memory and is never written to storage.
 */
export class LimiterActor {
  private readonly buckets = new TokenBuckets(20, 0.5)

  private readonly env: ActorEnv

  constructor(env: ActorEnv) {
    this.env = env
  }

  check(input: { key: string }): boolean {
    return this.buckets.has(input.key, this.env.clock.now())
  }

  take(input: { key: string; cost?: number }): boolean {
    return this.buckets.take(input.key, this.env.clock.now(), input.cost ?? 1)
  }
}
