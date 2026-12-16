export * from './ports.ts'
export * from './actor.ts'
export * from './api.ts'
export * from './config.ts'
export * from './errors.ts'
export * from './http.ts'
export { createWebAuthnVerifier } from './webauthn.ts'
export { UserActor } from './actors/user.ts'
export { GuildActor } from './actors/guild.ts'
export { ChannelActor } from './actors/channel.ts'
export { UsageActor } from './actors/usage.ts'
export { LimiterActor } from './actors/limiter.ts'

import type { ActorEnv, ActorKind } from './actor.ts'
import { UserActor } from './actors/user.ts'
import { GuildActor } from './actors/guild.ts'
import { ChannelActor } from './actors/channel.ts'
import { UsageActor } from './actors/usage.ts'
import { LimiterActor } from './actors/limiter.ts'

export type AnyActor = UserActor | GuildActor | ChannelActor | UsageActor | LimiterActor

export function createActor(kind: ActorKind, env: ActorEnv): AnyActor {
  switch (kind) {
    case 'user':
      return new UserActor(env)
    case 'guild':
      return new GuildActor(env)
    case 'channel':
      return new ChannelActor(env)
    case 'usage':
      return new UsageActor(env)
    case 'limiter':
      return new LimiterActor(env)
  }
}

export interface RpcResult {
  ok: boolean
  value?: unknown
  error?: string
}

/**
 * Calls a method by name for cross-actor RPC. Failures travel as values so that expected
 * errors such as a missing permission are not reported as uncaught exceptions.
 */
export async function invokeActor(
  actor: AnyActor,
  method: string,
  args: unknown[],
): Promise<RpcResult> {
  try {
    if (method.startsWith('_') || method === 'constructor') throw new Error('exedra:not_found')
    const fn = (actor as unknown as Record<string, unknown>)[method]
    if (typeof fn !== 'function') throw new Error('exedra:not_found')
    return { ok: true, value: await (fn as (...a: unknown[]) => unknown).apply(actor, args) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'exedra:internal' }
  }
}

export function unwrapRpc(result: RpcResult): unknown {
  if (!result.ok) throw new Error(result.error ?? 'exedra:internal')
  return result.value
}
