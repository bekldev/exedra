import { createServer, type IncomingMessage, type Server } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { mkdirSync, rmSync } from 'node:fs'
import { join, normalize, extname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  APP_SECURITY_HEADERS,
  type ActorEnv,
  type ActorKind,
  type AnyActor,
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
  createApi,
  createWebPushSender,
  invokeActor,
  unwrapRpc,
} from '@exedra/core'
import { randomId } from '@exedra/protocol'

class NodeSql implements SqlStorage {
  private depth = 0
  private db: DatabaseSync
  private readonly onWipe: () => void

  constructor(db: DatabaseSync, onWipe: () => void) {
    this.db = db
    this.onWipe = onWipe
  }

  exec<T>(query: string, ...params: SqlValue[]): T[] {
    const stmt = this.db.prepare(query)
    const trimmed = query.trimStart().toUpperCase()
    if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || / RETURNING /.test(trimmed)) {
      return stmt.all(...params) as T[]
    }
    stmt.run(...params)
    return []
  }

  transaction<T>(fn: () => T): T {
    const name = `sp${this.depth++}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const result = fn()
      this.db.exec(`RELEASE ${name}`)
      return result
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}`)
      this.db.exec(`RELEASE ${name}`)
      throw err
    } finally {
      this.depth--
    }
  }

  async deleteAll(): Promise<void> {
    const tables = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as { name: string }[]
    for (const t of tables) this.db.exec(`DROP TABLE IF EXISTS "${t.name}"`)
    this.onWipe()
  }
}

class NodeSocketHub implements SocketHub {
  readonly sockets = new Map<string, { ws: WebSocket; attachment: SocketAttachment }>()

  send(event: ServerEvent, filter?: (a: SocketAttachment) => boolean): void {
    const data = JSON.stringify(event)
    for (const { ws, attachment } of this.sockets.values()) {
      if (!filter || filter(attachment)) ws.send(data)
    }
  }

  close(filter: (a: SocketAttachment) => boolean, code: number, reason: string): void {
    for (const [connId, { ws, attachment }] of this.sockets) {
      if (filter(attachment)) {
        this.sockets.delete(connId)
        ws.close(code, reason)
      }
    }
  }

  count(filter?: (a: SocketAttachment) => boolean): number {
    let n = 0
    for (const { attachment } of this.sockets.values()) if (!filter || filter(attachment)) n++
    return n
  }

  list(): SocketAttachment[] {
    return [...this.sockets.values()].map((s) => s.attachment)
  }

  update(connId: string, state: SocketState): void {
    const socket = this.sockets.get(connId)
    if (socket) Object.assign(socket.attachment, state)
  }
}

/** Files are many and rarely used, so their databases do not stay open. */
const FILE_IDLE_MS = 30_000

interface Instance {
  actor: AnyActor
  sockets: NodeSocketHub
  timer?: NodeJS.Timeout
  db: DatabaseSync
  file: string | null
}

export const unavailableMedia: MediaProvider = {
  available: false,
  iceServers: () => [],
  createSession: () => Promise.reject(new Error('exedra:media_unavailable')),
  pushTracks: () => Promise.reject(new Error('exedra:media_unavailable')),
  pullTracks: () => Promise.reject(new Error('exedra:media_unavailable')),
  renegotiate: () => Promise.reject(new Error('exedra:media_unavailable')),
  closeTracks: () => Promise.reject(new Error('exedra:media_unavailable')),
}

export interface NodeAppOptions {
  config: CoreConfig
  verifier: PasskeyVerifier
  media?: MediaProvider
  push?: PushSender
  /** Directory for SQLite files. Omit to keep everything in memory. */
  dataDir?: string
  /** Built web app to serve. Omit to serve only the API. */
  staticDir?: string
  /** Public origin when running behind a TLS proxy, for example https://chat.example.org. */
  publicOrigin?: string
  /** Header that carries the client address when a trusted reverse proxy sits in front. */
  clientIpHeader?: string
  now?: () => number
}

/** Runs the Exedra core in a single Node.js process, one SQLite database per actor. */
export function createNodeApp(options: NodeAppOptions) {
  const now = options.now ?? (() => Date.now())
  const clock = { now }
  const media = options.media ?? unavailableMedia
  const push = options.push ?? createWebPushSender(options.config.sessionSigningKey)
  const instances = new Map<string, Instance>()

  if (options.dataDir) mkdirSync(options.dataDir, { recursive: true })

  function instance(kind: ActorKind, id: string): Instance {
    const key = `${kind}:${id}`
    let inst = instances.get(key)
    if (inst) return inst
    const file = options.dataDir
      ? join(options.dataDir, `${kind}-${Buffer.from(id).toString('hex')}.sqlite`)
      : null
    const db = new DatabaseSync(file ?? ':memory:')
    const sockets = new NodeSocketHub()
    const created: Instance = { actor: undefined as unknown as AnyActor, sockets, db, file }
    const sql = new NodeSql(db, () => {
      instances.delete(key)
      if (created.timer) clearTimeout(created.timer)
      setImmediate(() => {
        db.close()
        if (file) rmSync(file, { force: true })
      })
    })
    const env: ActorEnv = {
      sql,
      sockets,
      clock,
      media,
      push,
      config: options.config,
      directory,
      scheduler: {
        setAlarm(at: number) {
          if (created.timer) clearTimeout(created.timer)
          created.timer = setTimeout(
            () => {
              const a = created.actor as { alarm?: () => Promise<void> }
              void a
                .alarm?.()
                .catch((err: unknown) => console.error('alarm failed', (err as Error).name))
            },
            Math.max(0, Math.min(at - now(), 2 ** 31 - 1)),
          )
          created.timer.unref()
        },
        background(work: Promise<void>) {
          work.catch((err: unknown) => console.error('background work failed', (err as Error).name))
        },
      },
    }
    created.actor = createActor(kind, env)
    instances.set(key, created)
    inst = created
    return inst
  }

  function closeWhenIdle(kind: ActorKind, id: string): void {
    const key = `${kind}:${id}`
    const inst = instances.get(key)
    if (kind !== 'file' || !inst?.file) return
    if (inst.timer) clearTimeout(inst.timer)
    inst.timer = setTimeout(() => {
      instances.delete(key)
      inst.db.close()
    }, FILE_IDLE_MS)
    inst.timer.unref()
  }

  function proxy<T>(kind: ActorKind, id: string): T {
    return new Proxy(
      {},
      {
        get(_target, method) {
          if (typeof method !== 'string' || method === 'then') return undefined
          return async (...args: unknown[]) => {
            const result = await invokeActor(
              instance(kind, id).actor,
              method,
              structuredClone(args),
            )
            closeWhenIdle(kind, id)
            return structuredClone(unwrapRpc(result))
          }
        },
      },
    ) as T
  }

  const directory: Directory = {
    account: (id) => proxy('account', id),
    space: (id) => proxy('space', id),
    channel: (id) => proxy('channel', id),
    file: (id) => proxy('file', id),
    usage: () => proxy('usage', 'global'),
    limiter: (key) => proxy('limiter', key),
  }

  const api = createApi({ directory, verifier: options.verifier, config: options.config, clock })

  function toRequest(req: IncomingMessage, body: Buffer | null): Request {
    const origin = options.publicOrigin ?? `http://${req.headers.host ?? 'localhost'}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x))
      else if (v !== undefined) headers.set(k, v)
    }
    return new Request(new URL(req.url ?? '/', origin), {
      method: req.method ?? 'GET',
      headers,
      body: body && body.length > 0 ? new Uint8Array(body) : null,
    })
  }

  async function serveStatic(pathname: string): Promise<Response> {
    const dir = options.staticDir!
    const safe = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '')
    let file = join(dir, safe)
    if (!file.startsWith(dir)) return new Response('Not found', { status: 404 })
    try {
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html')
    } catch {
      file = join(dir, 'index.html')
    }
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.svg': 'image/svg+xml',
      '.json': 'application/json',
      '.webmanifest': 'application/manifest+json',
      '.png': 'image/png',
    }
    try {
      const data = await readFile(file)
      return new Response(new Uint8Array(data), {
        headers: {
          'Content-Type': types[extname(file)] ?? 'application/octet-stream',
          ...APP_SECURITY_HEADERS,
        },
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  }

  async function handleHttp(req: IncomingMessage): Promise<Response> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > 5 * 1024 * 1024) return new Response('Payload too large', { status: 413 })
      chunks.push(chunk as Buffer)
    }
    const request = toRequest(req, Buffer.concat(chunks))
    const url = new URL(request.url)
    if (url.pathname.startsWith('/api/')) {
      const forwarded = options.clientIpHeader
        ? req.headers[options.clientIpHeader.toLowerCase()]
        : undefined
      const clientIp =
        typeof forwarded === 'string' ? forwarded.split(',')[0]!.trim() : req.socket.remoteAddress
      return api.handle(request, { clientIp: clientIp ?? null })
    }
    if (options.staticDir && (request.method === 'GET' || request.method === 'HEAD')) {
      return serveStatic(url.pathname)
    }
    return new Response('Not found', { status: 404 })
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })

  function attachServer(server: Server): void {
    server.on('request', (req, res) => {
      handleHttp(req)
        .then(async (response) => {
          const headers: Record<string, string | string[]> = {}
          response.headers.forEach((v, k) => {
            if (k === 'set-cookie') headers[k] = response.headers.getSetCookie()
            else headers[k] = v
          })
          res.writeHead(response.status, headers)
          res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined)
        })
        .catch(() => {
          res.writeHead(500)
          res.end()
        })
    })

    server.on('upgrade', (req, socket, head) => {
      const request = toRequest(req, null)
      void api.authorizeSocket(request).then((target) => {
        if (!target.ok) {
          socket.write(`HTTP/1.1 ${target.response.status} Error\r\nConnection: close\r\n\r\n`)
          socket.destroy()
          return
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          const inst = instance(target.kind, target.id)
          const attachment: SocketAttachment = { connId: randomId(), ...target.attachment }
          inst.sockets.sockets.set(attachment.connId, { ws, attachment })
          ws.send(
            JSON.stringify({
              v: 2,
              type: 'hello',
              connId: attachment.connId,
            } satisfies ServerEvent),
          )
          ws.on('message', (data) => {
            const a = instance(target.kind, target.id).actor as {
              socketMessage?: (a: SocketAttachment, d: string) => void
            }
            a.socketMessage?.(attachment, String(data))
          })
          ws.on('close', () => {
            const { sockets, actor } = instance(target.kind, target.id)
            sockets.sockets.delete(attachment.connId)
            ;(actor as { socketClosed?: (a: SocketAttachment) => void }).socketClosed?.(attachment)
          })
        })
      })
    })
  }

  function listen(port: number, host = '127.0.0.1'): Promise<{ server: Server; port: number }> {
    const server = createServer()
    attachServer(server)
    return new Promise((resolve) => {
      server.listen(port, host, () => {
        const address = server.address()
        resolve({ server, port: typeof address === 'object' && address ? address.port : port })
      })
    })
  }

  function close(): void {
    for (const inst of instances.values()) {
      if (inst.timer) clearTimeout(inst.timer)
      for (const { ws } of inst.sockets.sockets.values()) ws.terminate()
      inst.db.close()
    }
    instances.clear()
    wss.close()
  }

  return { api, directory, listen, close }
}
