import { DurableObject } from 'cloudflare:workers'
import {
  type ActorEnv,
  type ActorKind,
  type AnyActor,
  type Api,
  type CoreConfig,
  type Directory,
  type MediaProvider,
  type PasskeyVerifier,
  type PushSender,
  type SocketAttachment,
  type ServerEvent,
  type SocketHub,
  type SocketState,
  type SqlStorage,
  type SqlValue,
  createActor,
  type RpcResult,
  createApi,
  createWebPushSender,
  defaultConfig,
  invokeActor,
  unwrapRpc,
} from '@exedra/core'
import { randomId } from '@exedra/protocol'
import { createRealtimeMedia } from './realtime.ts'

export interface Env {
  ACCOUNT: DurableObjectNamespace<ActorObject>
  SPACE: DurableObjectNamespace<ActorObject>
  CHANNEL_STORE: DurableObjectNamespace<ActorObject>
  FILE: DurableObjectNamespace<ActorObject>
  USAGE: DurableObjectNamespace<ActorObject>
  LIMITER: DurableObjectNamespace<ActorObject>
  ASSETS?: Fetcher
  SESSION_SIGNING_KEY: string
  REALTIME_APP_ID?: string
  REALTIME_APP_TOKEN?: string
  MEDIA_BUDGET_GB?: string
  FILE_STORAGE_GB?: string
}

export interface ActorObject extends Rpc.DurableObjectBranded {
  rpc(method: string, args: unknown[]): Promise<RpcResult>
}

export interface CloudflareAppOptions {
  verifier: PasskeyVerifier
  media?: (env: Env) => MediaProvider
  push?: (env: Env) => PushSender
  /** Replaces single defaults, e.g. shorter waiting times in tests. */
  config?: Partial<CoreConfig>
}

const SOCKET_HEADER = 'X-Exedra-Socket'

function toDo(value: SqlValue): SqlValue | ArrayBuffer {
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer
  }
  return value
}

class DoSql implements SqlStorage {
  wiped = false
  private readonly storage: DurableObjectStorage

  constructor(storage: DurableObjectStorage) {
    this.storage = storage
  }

  exec<T>(query: string, ...params: SqlValue[]): T[] {
    const rows = this.storage.sql.exec(query, ...params.map(toDo)).toArray()
    for (const row of rows) {
      for (const [k, v] of Object.entries(row)) {
        if (v instanceof ArrayBuffer) (row as Record<string, unknown>)[k] = new Uint8Array(v)
      }
    }
    return rows as T[]
  }

  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn)
  }

  async deleteAll(): Promise<void> {
    await this.storage.deleteAlarm()
    await this.storage.deleteAll()
    this.wiped = true
  }
}

class DoSockets implements SocketHub {
  private readonly ctx: DurableObjectState

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx
  }

  private each(fn: (ws: WebSocket, a: SocketAttachment) => void): void {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as SocketAttachment | null
      if (a) fn(ws, a)
    }
  }

  send(event: ServerEvent, filter?: (a: SocketAttachment) => boolean): void {
    const data = JSON.stringify(event)
    this.each((ws, a) => {
      if (filter && !filter(a)) return
      try {
        ws.send(data)
      } catch {
        // The socket is already closing; the runtime cleans it up.
      }
    })
  }

  close(filter: (a: SocketAttachment) => boolean, code: number, reason: string): void {
    this.each((ws, a) => {
      if (filter(a)) ws.close(code, reason)
    })
  }

  count(filter?: (a: SocketAttachment) => boolean): number {
    let n = 0
    this.each((_ws, a) => {
      if (!filter || filter(a)) n++
    })
    return n
  }

  list(): SocketAttachment[] {
    const all: SocketAttachment[] = []
    this.each((_ws, a) => all.push(a))
    return all
  }

  update(connId: string, state: SocketState): void {
    this.each((ws, a) => {
      if (a.connId === connId) ws.serializeAttachment({ ...a, ...state })
    })
  }
}

function configFrom(env: Env): CoreConfig {
  const config = defaultConfig(env.SESSION_SIGNING_KEY)
  const budget = Number(env.MEDIA_BUDGET_GB ?? '')
  if (Number.isFinite(budget) && budget > 0 && budget <= 1000) {
    config.monthlyMediaBudgetBytes = budget * 1_000_000_000
  }
  const storage = Number(env.FILE_STORAGE_GB || 'NaN')
  if (Number.isFinite(storage) && storage >= 0) config.fileStorageBytes = storage * 1_000_000_000
  return config
}

function rpcProxy<T>(stub: DurableObjectStub<ActorObject>): T {
  return new Proxy(
    {},
    {
      get(_target, method) {
        if (typeof method !== 'string' || method === 'then') return undefined
        return async (...args: unknown[]) => unwrapRpc((await stub.rpc(method, args)) as RpcResult)
      },
    },
  ) as T
}

function directoryFor(env: Env): Directory {
  const get = <T>(ns: DurableObjectNamespace<ActorObject>, name: string): T =>
    rpcProxy<T>(ns.get(ns.idFromName(name)))
  return {
    account: (id) => get(env.ACCOUNT, id),
    space: (id) => get(env.SPACE, id),
    channel: (id) => get(env.CHANNEL_STORE, id),
    file: (id) => get(env.FILE, id),
    usage: () => get(env.USAGE, 'global'),
    limiter: (key) => get(env.LIMITER, key),
  }
}

/** Builds the Worker and its Durable Object classes around the platform-neutral core. */
export function createCloudflareApp(options: CloudflareAppOptions) {
  const mediaFor =
    options.media ??
    ((env: Env) => createRealtimeMedia(env.REALTIME_APP_ID, env.REALTIME_APP_TOKEN))

  const pushFor = options.push ?? ((env: Env) => createWebPushSender(env.SESSION_SIGNING_KEY))

  function actorClass(kind: ActorKind) {
    return class extends DurableObject<Env> implements ActorObject {
      private actor: AnyActor
      private sql: DoSql

      constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env)
        this.sql = new DoSql(ctx.storage)
        this.actor = this.build()
      }

      private build(): AnyActor {
        this.sql = new DoSql(this.ctx.storage)
        const actorEnv: ActorEnv = {
          sql: this.sql,
          sockets: new DoSockets(this.ctx),
          clock: { now: () => Date.now() },
          scheduler: {
            setAlarm: (at) => void this.ctx.storage.setAlarm(at),
            background: (work) => this.ctx.waitUntil(work.catch(() => undefined)),
          },
          directory: directoryFor(this.env),
          media: mediaFor(this.env),
          push: pushFor(this.env),
          config: { ...configFrom(this.env), ...options.config },
        }
        return createActor(kind, actorEnv)
      }

      async rpc(method: string, args: unknown[]): Promise<RpcResult> {
        if (this.sql.wiped) this.actor = this.build()
        return invokeActor(this.actor, method, args)
      }

      override async fetch(request: Request): Promise<Response> {
        const raw = request.headers.get(SOCKET_HEADER)
        if (!raw || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return new Response('Bad request', { status: 400 })
        }
        const attachment = JSON.parse(raw) as SocketAttachment
        const pair = new WebSocketPair()
        const [client, server] = [pair[0], pair[1]]
        this.ctx.acceptWebSocket(server)
        server.serializeAttachment(attachment)
        server.send(
          JSON.stringify({ v: 2, type: 'hello', connId: attachment.connId } satisfies ServerEvent),
        )
        return new Response(null, { status: 101, webSocket: client })
      }

      override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
        const a = ws.deserializeAttachment() as SocketAttachment | null
        const actor = this.actor as { socketMessage?: (a: SocketAttachment, d: string) => void }
        if (a && typeof message === 'string') actor.socketMessage?.(a, message)
      }

      override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
        try {
          ws.close(code, reason)
        } catch {
          // Already closed.
        }
        this.closed(ws)
      }

      override async webSocketError(ws: WebSocket): Promise<void> {
        this.closed(ws)
      }

      private closed(ws: WebSocket): void {
        const a = ws.deserializeAttachment() as SocketAttachment | null
        const actor = this.actor as { socketClosed?: (a: SocketAttachment) => void }
        if (a) actor.socketClosed?.(a)
      }

      override async alarm(): Promise<void> {
        const actor = this.actor as { alarm?: () => Promise<void> }
        await actor.alarm?.()
      }
    }
  }

  let cached: { env: Env; api: Api } | undefined
  function apiFor(env: Env): Api {
    if (!cached || cached.env !== env) {
      cached = {
        env,
        api: createApi({
          directory: directoryFor(env),
          verifier: options.verifier,
          config: { ...configFrom(env), ...options.config },
          clock: { now: () => Date.now() },
        }),
      }
    }
    return cached.api
  }

  const worker: ExportedHandler<Env> = {
    async fetch(request, env) {
      const url = new URL(request.url)
      if (!url.pathname.startsWith('/api/')) {
        return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 })
      }
      const api = apiFor(env)
      if (api.isSocketPath(url.pathname)) {
        const target = await api.authorizeSocket(request)
        if (!target.ok) return target.response
        const ns = target.kind === 'account' ? env.ACCOUNT : env.SPACE
        const attachment: SocketAttachment = { connId: randomId(), ...target.attachment }
        const headers = new Headers(request.headers)
        headers.set(SOCKET_HEADER, JSON.stringify(attachment))
        return ns.get(ns.idFromName(target.id)).fetch(new Request(request, { headers }))
      }
      return api.handle(request, { clientIp: request.headers.get('CF-Connecting-IP') })
    },
  }

  return {
    worker,
    AccountDO: actorClass('account'),
    SpaceDO: actorClass('space'),
    ChannelStoreDO: actorClass('channel'),
    FileDO: actorClass('file'),
    UsageDO: actorClass('usage'),
    LimiterDO: actorClass('limiter'),
  }
}
