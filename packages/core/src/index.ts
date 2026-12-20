export * from './ports.ts'
export * from './actor.ts'
export * from './api.ts'
export * from './config.ts'
export * from './errors.ts'
export * from './http.ts'
export * from './webpush.ts'
export { createWebAuthnVerifier } from './webauthn.ts'
export { AccountActor } from './actors/account.ts'
export { SpaceActor } from './actors/space.ts'
export { ChannelActor } from './actors/channel.ts'
export { FileActor } from './actors/file.ts'
export { UsageActor } from './actors/usage.ts'
export { LimiterActor } from './actors/limiter.ts'

import type { ActorEnv, ActorKind } from './actor.ts'
import { AccountActor } from './actors/account.ts'
import { SpaceActor } from './actors/space.ts'
import { ChannelActor } from './actors/channel.ts'
import { FileActor } from './actors/file.ts'
import { UsageActor } from './actors/usage.ts'
import { LimiterActor } from './actors/limiter.ts'

export type AnyActor =
  AccountActor | SpaceActor | ChannelActor | FileActor | UsageActor | LimiterActor

export function createActor(kind: ActorKind, env: ActorEnv): AnyActor {
  switch (kind) {
    case 'account':
      return new AccountActor(env)
    case 'space':
      return new SpaceActor(env)
    case 'channel':
      return new ChannelActor(env)
    case 'file':
      return new FileActor(env)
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
