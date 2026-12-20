import type { CoreConfig } from './config.ts'
import type {
  Clock,
  MediaProvider,
  PushSender,
  Scheduler,
  SocketAttachment,
  SocketHub,
  SqlStorage,
} from './ports.ts'
import type { AccountActor } from './actors/account.ts'
import type { SpaceActor } from './actors/space.ts'
import type { ChannelActor } from './actors/channel.ts'
import type { FileActor } from './actors/file.ts'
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
  account(id: string): Remote<AccountActor>
  space(id: string): Remote<SpaceActor>
  channel(id: string): Remote<ChannelActor>
  file(id: string): Remote<FileActor>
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
  push: PushSender
  config: CoreConfig
}

/** Lifecycle hooks the adapters call. */
export interface ActorHooks {
  alarm?(): Promise<void>
  socketMessage?(attachment: SocketAttachment, data: string): void
  socketClosed?(attachment: SocketAttachment): void
}

export type ActorKind = 'account' | 'space' | 'channel' | 'file' | 'usage' | 'limiter'
