import type { CoreConfig } from './config.ts'
import type {
  Clock,
  MediaProvider,
  Scheduler,
  SocketAttachment,
  SocketHub,
  SqlStorage,
} from './ports.ts'
import type { UserActor } from './actors/user.ts'
import type { GuildActor } from './actors/guild.ts'
import type { ChannelActor } from './actors/channel.ts'
import type { UsageActor } from './actors/usage.ts'
import type { LimiterActor } from './actors/limiter.ts'

/** The callable surface of an actor as seen from another actor or the API layer. */
export type Remote<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: T[K] extends (
    ...args: infer A
  ) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never
}

export interface Directory {
  user(id: string): Remote<UserActor>
  guild(id: string): Remote<GuildActor>
  channel(id: string): Remote<ChannelActor>
  usage(): Remote<UsageActor>
  limiter(key: string): Remote<LimiterActor>
}

export interface ActorEnv {
  sql: SqlStorage
  sockets: SocketHub
  clock: Clock
  scheduler: Scheduler
  directory: Directory
  media: MediaProvider
  config: CoreConfig
}

/** Lifecycle hooks the adapters call. */
export interface ActorHooks {
  alarm?(): Promise<void>
  socketMessage?(attachment: SocketAttachment, data: string): void
  socketClosed?(attachment: SocketAttachment): void
}

export type ActorKind = 'user' | 'guild' | 'channel' | 'usage' | 'limiter'
