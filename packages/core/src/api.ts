import type { z } from 'zod'
import {
  API_PREFIX,
  AckRequest,
  CallStateRequest,
  CloseTracksRequest,
  CommitRequest,
  CreateChannelRequest,
  CreateDmRequest,
  CreateGuildRequest,
  CreateInviteRequest,
  ErrorCode,
  Id,
  InitGroupRequest,
  KeyPackageUpload,
  LIMITS,
  LinkCreateRequest,
  LinkOptionsRequest,
  LinkVerifyRequest,
  LoginOptionsRequest,
  LoginVerifyRequest,
  PullTracksRequest,
  PushTracksRequest,
  RegisterOptionsRequest,
  RegisterVerifyRequest,
  RenameChannelRequest,
  RenameGuildRequest,
  RenegotiateRequest,
  ResetGroupRequest,
  SendMessageRequest,
  SetRoleRequest,
  UpdateProfileRequest,
  fromBase64Url,
  randomId,
  utf8,
} from '@exedra/protocol'
import type { Directory } from './actor.ts'
import type { CoreConfig } from './config.ts'
import { ApiError, fail, toApiError } from './errors.ts'
import {
  SESSION_COOKIE,
  clearSessionCookie,
  errorResponse,
  json,
  networkPrefix,
  readCookie,
  sessionCookie,
} from './http.ts'
import type { Clock, PasskeyVerifier, WebAuthnJsonObject } from './ports.ts'
import { type ChallengeToken, type SessionToken, signToken, verifyToken } from './tokens.ts'
import { sha256 } from './util.ts'

export interface ApiDeps {
  directory: Directory
  verifier: PasskeyVerifier
  config: CoreConfig
  clock: Clock
}

export interface RequestContext {
  /** Client address as reported by the platform. Only its network prefix is used, hashed. */
  clientIp: string | null
}

export interface Identity {
  userId: string
  deviceId: string
  sessionId: string
  displayName: string
}

export type SocketTarget =
  | { ok: true; kind: 'user' | 'guild'; id: string; identity: Identity }
  | { ok: false; response: Response }

const MAX_BODY_BYTES = 2 * 1024 * 1024

interface Route {
  method: string
  pattern: RegExp
  auth: boolean
  handler: (ctx: HandlerContext) => Promise<Response>
}

interface HandlerContext {
  request: Request
  params: string[]
  identity: Identity
  origin: string
  rpId: string
  body<T extends z.ZodType>(schema: T): Promise<z.infer<T>>
}

function id(value: string | undefined): string {
  const parsed = Id.safeParse(value)
  if (!parsed.success) fail(ErrorCode.badRequest)
  return parsed.data
}

export function createApi(deps: ApiDeps) {
  const { directory, verifier, config, clock } = deps
  const dir = directory

  async function readBody<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
    const length = Number(request.headers.get('Content-Length') ?? '0')
    if (length > MAX_BODY_BYTES) fail(ErrorCode.badRequest)
    const text = await request.text()
    if (text.length > MAX_BODY_BYTES) fail(ErrorCode.badRequest)
    let raw: unknown
    try {
      raw = text.length === 0 ? {} : JSON.parse(text)
    } catch {
      fail(ErrorCode.badRequest)
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) fail(ErrorCode.badRequest)
    return parsed.data
  }

  async function issueSession(
    userId: string,
    deviceId: string,
    sessionId: string,
  ): Promise<string> {
    const token = await signToken<SessionToken>(config.sessionSigningKey, {
      p: 'session',
      u: userId,
      d: deviceId,
      s: sessionId,
      e: clock.now() + config.sessionTtlMs,
    })
    return sessionCookie(token, Math.floor(config.sessionTtlMs / 1000))
  }

  async function authenticate(request: Request, cost = 1): Promise<Identity> {
    const token = readCookie(request, SESSION_COOKIE)
    if (!token) fail(ErrorCode.unauthorized)
    const session = await verifyToken<SessionToken>(
      config.sessionSigningKey,
      token,
      'session',
      clock.now(),
    )
    if (!session) fail(ErrorCode.unauthorized)
    const { displayName } = await dir.user(session.u).authorize({
      sessionId: session.s,
      deviceId: session.d,
      cost,
    })
    return { userId: session.u, deviceId: session.d, sessionId: session.s, displayName }
  }

  async function limitAnonymous(ctx: RequestContext): Promise<void> {
    const key = await sha256(`exedra-rl:${networkPrefix(ctx.clientIp)}`)
    if (!(await dir.limiter(key).take({ key }))) fail(ErrorCode.rateLimited)
  }

  async function challengeToken(
    payload: Omit<ChallengeToken, 'e' | 'c'>,
  ): Promise<{ token: string; challenge: string }> {
    const challenge = randomId(32)
    const token = await signToken<ChallengeToken>(config.sessionSigningKey, {
      ...payload,
      c: challenge,
      e: clock.now() + config.challengeTtlMs,
    })
    return { token, challenge }
  }

  async function openChallenge(
    token: string,
    purpose: ChallengeToken['p'],
  ): Promise<ChallengeToken> {
    const payload = await verifyToken<ChallengeToken>(
      config.sessionSigningKey,
      token,
      purpose,
      clock.now(),
    )
    if (!payload) fail(ErrorCode.unauthorized)
    return payload
  }

  async function linkSecretHash(secret: string): Promise<string> {
    const bytes = fromBase64Url(secret)
    const prefix = utf8('exedra link v1')
    const all = new Uint8Array(prefix.length + bytes.length)
    all.set(prefix)
    all.set(bytes, prefix.length)
    return sha256(all)
  }

  async function dmChannelId(a: string, b: string): Promise<string> {
    const [x, y] = a < b ? [a, b] : [b, a]
    return (await sha256(`exedra-dm:${config.sessionSigningKey}:${x}:${y}`)).slice(0, 22)
  }

  const routes: Route[] = []
  const route = (method: string, path: string, auth: boolean, handler: Route['handler']) => {
    const pattern = new RegExp(`^${API_PREFIX}${path.replace(/:[a-z]+/g, '([^/]+)')}$`)
    routes.push({ method, pattern, auth, handler })
  }

  // ---------- Registration and sign-in ----------

  route('POST', '/auth/register/options', false, async (c) => {
    const body = await c.body(RegisterOptionsRequest)
    const userId = randomId()
    const deviceId = randomId()
    const { token, challenge } = await challengeToken({
      p: 'register',
      u: userId,
      d: deviceId,
      n: body.displayName,
    })
    const options = await verifier.registrationOptions({
      rpId: c.rpId,
      rpName: config.rpName,
      userId,
      userName: body.displayName,
      challenge,
    })
    return json({ options, token })
  })

  route('POST', '/auth/register/verify', false, async (c) => {
    const body = await c.body(RegisterVerifyRequest)
    const t = await openChallenge(body.token, 'register')
    const credential = await verifier.verifyRegistration({
      response: body.response as WebAuthnJsonObject,
      expectedChallenge: t.c,
      expectedOrigin: c.origin,
      expectedRpId: c.rpId,
    })
    const sessionId = randomId()
    await dir.user(t.u!).createAccount({
      userId: t.u!,
      displayName: t.n!,
      deviceId: t.d!,
      deviceLabel: body.deviceLabel,
      credential,
      sessionId,
      sessionExpiresAt: clock.now() + config.sessionTtlMs,
      challengeHash: await sha256(t.c),
    })
    return json({ userId: t.u, deviceId: t.d }, 200, {
      'Set-Cookie': await issueSession(t.u!, t.d!, sessionId),
    })
  })

  route('POST', '/auth/login/options', false, async (c) => {
    await c.body(LoginOptionsRequest)
    const { token, challenge } = await challengeToken({ p: 'login' })
    const options = await verifier.authenticationOptions({ rpId: c.rpId, challenge })
    return json({ options, token })
  })

  route('POST', '/auth/login/verify', false, async (c) => {
    const body = await c.body(LoginVerifyRequest)
    const t = await openChallenge(body.token, 'login')
    const response = body.response as { id: string; response?: { userHandle?: unknown } }
    const userId = id(
      typeof response.response?.userHandle === 'string' ? response.response.userHandle : undefined,
    )
    const credential = await dir
      .user(userId)
      .getCredential({ credentialId: response.id })
      .catch(() => null)
    if (!credential) fail(ErrorCode.unauthorized)
    const { newCounter } = await verifier.verifyAuthentication({
      response: body.response as WebAuthnJsonObject,
      expectedChallenge: t.c,
      expectedOrigin: c.origin,
      expectedRpId: c.rpId,
      credential,
    })
    const sessionId = randomId()
    const user = dir.user(userId)
    const { deviceId, newDevice } = await user.completeLogin({
      credentialId: credential.id,
      newCounter,
      challengeHash: await sha256(t.c),
      sessionId,
      expiresAt: clock.now() + config.sessionTtlMs,
      deviceId: body.deviceId,
      newDeviceId: randomId(),
      deviceLabel: body.deviceLabel,
    })
    if (newDevice) await user.announceDevices()
    return json({ userId, deviceId, newDevice }, 200, {
      'Set-Cookie': await issueSession(userId, deviceId, sessionId),
    })
  })

  route('POST', '/auth/logout', true, async (c) => {
    await dir.user(c.identity.userId).logout({ sessionId: c.identity.sessionId })
    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() })
  })

  // ---------- Device linking ----------

  route('POST', '/me/links', true, async (c) => {
    const body = await c.body(LinkCreateRequest)
    return json(await dir.user(c.identity.userId).createLink({ secretHash: body.secretHash }))
  })

  route('POST', '/link/options', false, async (c) => {
    const body = await c.body(LinkOptionsRequest)
    const secretHash = await linkSecretHash(body.secret)
    const { displayName } = await dir
      .user(body.userId)
      .checkLink({ linkId: body.linkId, secretHash })
    const deviceId = randomId()
    const { token, challenge } = await challengeToken({
      p: 'link',
      u: body.userId,
      d: deviceId,
      l: body.linkId,
    })
    const options = await verifier.registrationOptions({
      rpId: c.rpId,
      rpName: config.rpName,
      userId: body.userId,
      userName: displayName,
      challenge,
    })
    return json({ options, token, displayName })
  })

  route('POST', '/link/verify', false, async (c) => {
    const body = await c.body(LinkVerifyRequest)
    const t = await openChallenge(body.token, 'link')
    if (t.u !== body.userId || t.l !== body.linkId) fail(ErrorCode.unauthorized)
    const credential = await verifier.verifyRegistration({
      response: body.response as WebAuthnJsonObject,
      expectedChallenge: t.c,
      expectedOrigin: c.origin,
      expectedRpId: c.rpId,
    })
    const sessionId = randomId()
    await dir.user(body.userId).addLinkedDevice({
      linkId: body.linkId,
      secretHash: await linkSecretHash(body.secret),
      deviceId: t.d!,
      deviceLabel: body.deviceLabel,
      credential,
      sessionId,
      sessionExpiresAt: clock.now() + config.sessionTtlMs,
      challengeHash: await sha256(t.c),
    })
    return json({ userId: body.userId, deviceId: t.d }, 200, {
      'Set-Cookie': await issueSession(body.userId, t.d!, sessionId),
    })
  })

  // ---------- Account ----------

  route('GET', '/me', true, async (c) =>
    json(await dir.user(c.identity.userId).me({ deviceId: c.identity.deviceId })),
  )

  route('PATCH', '/me', true, async (c) => {
    const body = await c.body(UpdateProfileRequest)
    await dir.user(c.identity.userId).updateProfile({ displayName: body.displayName })
    return json({ ok: true })
  })

  route('DELETE', '/me', true, async (c) => {
    await dir.user(c.identity.userId).deleteAccount()
    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() })
  })

  route('DELETE', '/me/devices/:id', true, async (c) => {
    const deviceId = id(c.params[0])
    await dir.user(c.identity.userId).removeDevice({ deviceId })
    const extra: Record<string, string> =
      deviceId === c.identity.deviceId ? { 'Set-Cookie': clearSessionCookie() } : {}
    return json({ ok: true }, 200, extra)
  })

  route('POST', '/me/key-packages', true, async (c) => {
    const body = await c.body(KeyPackageUpload)
    return json(
      await dir
        .user(c.identity.userId)
        .uploadKeyPackages({ deviceId: c.identity.deviceId, items: body.keyPackages }),
    )
  })

  route('GET', '/me/key-packages', true, async (c) =>
    json(await dir.user(c.identity.userId).keyPackageCounts({ deviceId: c.identity.deviceId })),
  )

  route('GET', '/me/welcomes', true, async (c) =>
    json({
      welcomes: await dir.user(c.identity.userId).listWelcomes({ deviceId: c.identity.deviceId }),
    }),
  )

  route('DELETE', '/me/welcomes/:id', true, async (c) => {
    const welcomeId = Number(c.params[0])
    if (!Number.isSafeInteger(welcomeId)) fail(ErrorCode.badRequest)
    await dir
      .user(c.identity.userId)
      .deleteWelcome({ deviceId: c.identity.deviceId, id: welcomeId })
    return json({ ok: true })
  })

  // ---------- Guilds ----------

  route('POST', '/guilds', true, async (c) => {
    const body = await c.body(CreateGuildRequest)
    const me = dir.user(c.identity.userId)
    if ((await me.guildCount()) >= LIMITS.guildsPerUser) fail(ErrorCode.limitReached)
    const profile = await me.publicProfile()
    const guildId = randomId()
    await dir.guild(guildId).create({
      guildId,
      name: body.name,
      owner: profile,
      firstChannel: { id: randomId(), name: body.firstChannelName },
    })
    return json({ guildId })
  })

  route('GET', '/guilds/:id', true, async (c) =>
    json(await dir.guild(id(c.params[0])).snapshot({ userId: c.identity.userId })),
  )

  route('PATCH', '/guilds/:id', true, async (c) => {
    const body = await c.body(RenameGuildRequest)
    await dir.guild(id(c.params[0])).rename({ userId: c.identity.userId, name: body.name })
    return json({ ok: true })
  })

  route('DELETE', '/guilds/:id', true, async (c) => {
    await dir.guild(id(c.params[0])).destroy({ userId: c.identity.userId })
    return json({ ok: true })
  })

  route('POST', '/guilds/:id/leave', true, async (c) => {
    await dir.guild(id(c.params[0])).leave({ userId: c.identity.userId })
    return json({ ok: true })
  })

  route('POST', '/guilds/:id/channels', true, async (c) => {
    const body = await c.body(CreateChannelRequest)
    const channelId = randomId()
    await dir
      .guild(id(c.params[0]))
      .createChannel({ userId: c.identity.userId, channelId, ...body })
    return json({ channelId })
  })

  route('PATCH', '/guilds/:id/channels/:id', true, async (c) => {
    const body = await c.body(RenameChannelRequest)
    await dir
      .guild(id(c.params[0]))
      .renameChannel({ userId: c.identity.userId, channelId: id(c.params[1]), name: body.name })
    return json({ ok: true })
  })

  route('DELETE', '/guilds/:id/channels/:id', true, async (c) => {
    await dir
      .guild(id(c.params[0]))
      .deleteChannel({ userId: c.identity.userId, channelId: id(c.params[1]) })
    return json({ ok: true })
  })

  route('POST', '/guilds/:id/invites', true, async (c) => {
    const body = await c.body(CreateInviteRequest)
    const code = randomId(16)
    const expiresAt = clock.now() + body.ttlSeconds * 1000
    await dir
      .guild(id(c.params[0]))
      .createInvite({ userId: c.identity.userId, codeHash: await sha256(code), expiresAt })
    return json({ code, expiresAt })
  })

  route('PATCH', '/guilds/:id/members/:id', true, async (c) => {
    const body = await c.body(SetRoleRequest)
    await dir
      .guild(id(c.params[0]))
      .setRole({ userId: c.identity.userId, targetId: id(c.params[1]), role: body.role })
    return json({ ok: true })
  })

  route('DELETE', '/guilds/:id/members/:id', true, async (c) => {
    await dir.guild(id(c.params[0])).kick({ userId: c.identity.userId, targetId: id(c.params[1]) })
    return json({ ok: true })
  })

  route('GET', '/invites/:id/:id', true, async (c) =>
    json(
      await dir.guild(id(c.params[0])).previewInvite({ codeHash: await sha256(id(c.params[1])) }),
    ),
  )

  route('POST', '/invites/:id/:id', true, async (c) => {
    const guildId = id(c.params[0])
    const me = dir.user(c.identity.userId)
    if ((await me.guildCount()) >= LIMITS.guildsPerUser) fail(ErrorCode.limitReached)
    const profile = await me.publicProfile()
    await dir.guild(guildId).acceptInvite({
      codeHash: await sha256(id(c.params[1])),
      userId: c.identity.userId,
      displayName: profile.displayName,
      deviceIds: profile.deviceIds,
    })
    return json({ guildId })
  })

  // ---------- Direct messages ----------

  route('POST', '/dms', true, async (c) => {
    const body = await c.body(CreateDmRequest)
    if (body.userId === c.identity.userId) fail(ErrorCode.badRequest)
    const me = dir.user(c.identity.userId)
    const peer = dir.user(body.userId)
    const existing = await me.findDm({ peerId: body.userId })
    if (existing) return json({ channelId: existing })
    const shares = await peer.sharesGuild({ guildIds: await me.guildIds() }).catch(() => false)
    if (!shares) fail(ErrorCode.forbidden)
    const [mine, theirs] = await Promise.all([me.publicProfile(), peer.publicProfile()])
    const channelId = await dmChannelId(c.identity.userId, body.userId)
    await dir.channel(channelId).setup({
      channelId,
      kind: 'dm',
      parent: { type: 'dm', id: channelId },
      members: [
        { userId: mine.userId, deviceIds: mine.deviceIds },
        { userId: theirs.userId, deviceIds: theirs.deviceIds },
      ],
    })
    await me.addDm({ channelId, peerId: theirs.userId, peerName: theirs.displayName })
    await peer.addDm({ channelId, peerId: mine.userId, peerName: mine.displayName })
    return json({ channelId })
  })

  // ---------- Channels ----------

  const who = (c: HandlerContext) => ({ userId: c.identity.userId, deviceId: c.identity.deviceId })

  route('GET', '/channels/:id', true, async (c) =>
    json(await dir.channel(id(c.params[0])).state(who(c))),
  )

  route('POST', '/channels/:id/init', true, async (c) => {
    const body = await c.body(InitGroupRequest)
    return json(await dir.channel(id(c.params[0])).initGroup({ ...who(c), ...body }))
  })

  route('POST', '/channels/:id/sync', true, async (c) =>
    json(await dir.channel(id(c.params[0])).sync(who(c))),
  )

  route('POST', '/channels/:id/commit', true, async (c) => {
    const body = await c.body(CommitRequest)
    return json(await dir.channel(id(c.params[0])).commit({ ...who(c), ...body }))
  })

  route('POST', '/channels/:id/messages', true, async (c) => {
    const body = await c.body(SendMessageRequest)
    return json(await dir.channel(id(c.params[0])).send({ ...who(c), ...body }))
  })

  route('GET', '/channels/:id/messages', true, async (c) => {
    const url = new URL(c.request.url)
    const after = Number(url.searchParams.get('after') ?? '0')
    const limit = Number(url.searchParams.get('limit') ?? String(LIMITS.messagesPerPage))
    if (!Number.isSafeInteger(after) || !Number.isSafeInteger(limit) || after < 0)
      fail(ErrorCode.badRequest)
    return json(await dir.channel(id(c.params[0])).list({ ...who(c), after, limit }))
  })

  route('DELETE', '/channels/:id/messages/:seq', true, async (c) => {
    const seq = Number(c.params[1])
    if (!Number.isSafeInteger(seq) || seq < 1) fail(ErrorCode.badRequest)
    await dir.channel(id(c.params[0])).deleteMessage({ ...who(c), seq })
    return json({ ok: true })
  })

  route('POST', '/channels/:id/ack', true, async (c) => {
    const body = await c.body(AckRequest)
    await dir.channel(id(c.params[0])).ack({ ...who(c), seq: body.seq })
    return json({ ok: true })
  })

  route('POST', '/channels/:id/reset', true, async (c) => {
    const body = await c.body(ResetGroupRequest)
    return json(
      await dir.channel(id(c.params[0])).resetGroup({ ...who(c), ciphersuite: body.ciphersuite }),
    )
  })

  route('POST', '/channels/:id/rejoin', true, async (c) =>
    json(await dir.channel(id(c.params[0])).rejoin(who(c))),
  )

  // ---------- Calls ----------

  route('POST', '/calls/:id/join', true, async (c) =>
    json(await dir.channel(id(c.params[0])).callJoin(who(c))),
  )

  route('POST', '/calls/:id/push', true, async (c) => {
    const body = await c.body(PushTracksRequest)
    return json(await dir.channel(id(c.params[0])).callPush({ ...who(c), ...body }))
  })

  route('POST', '/calls/:id/pull', true, async (c) => {
    const body = await c.body(PullTracksRequest)
    return json(await dir.channel(id(c.params[0])).callPull({ ...who(c), ...body }))
  })

  route('POST', '/calls/:id/renegotiate', true, async (c) => {
    const body = await c.body(RenegotiateRequest)
    await dir.channel(id(c.params[0])).callRenegotiate({ ...who(c), sdp: body.sdp })
    return json({ ok: true })
  })

  route('POST', '/calls/:id/close', true, async (c) => {
    const body = await c.body(CloseTracksRequest)
    return json(await dir.channel(id(c.params[0])).callClose({ ...who(c), ...body }))
  })

  route('POST', '/calls/:id/state', true, async (c) => {
    const body = await c.body(CallStateRequest)
    await dir.channel(id(c.params[0])).callUpdate({ ...who(c), ...body })
    return json({ ok: true })
  })

  route('POST', '/calls/:id/heartbeat', true, async (c) =>
    json(await dir.channel(id(c.params[0])).callHeartbeat(who(c))),
  )

  route('POST', '/calls/:id/leave', true, async (c) => {
    await dir.channel(id(c.params[0])).callLeave(who(c))
    return json({ ok: true })
  })

  // ---------- Dispatch ----------

  function originOf(request: Request): { origin: string; rpId: string } {
    const url = new URL(request.url)
    return { origin: url.origin, rpId: url.hostname }
  }

  /** Rejects cross-site requests. Browsers always send Origin on these methods. */
  function checkOrigin(request: Request, origin: string): void {
    if (request.method === 'GET' || request.method === 'HEAD') return
    if (request.headers.get('Origin') !== origin) fail(ErrorCode.forbidden)
  }

  async function handle(request: Request, ctx: RequestContext): Promise<Response> {
    try {
      const url = new URL(request.url)
      const { origin, rpId } = originOf(request)
      for (const r of routes) {
        if (r.method !== request.method) continue
        const match = r.pattern.exec(url.pathname)
        if (!match) continue
        checkOrigin(request, origin)
        let identity: Identity
        if (r.auth) {
          identity = await authenticate(request)
        } else {
          await limitAnonymous(ctx)
          identity = { userId: '', deviceId: '', sessionId: '', displayName: '' }
        }
        return await r.handler({
          request,
          params: match.slice(1),
          identity,
          origin,
          rpId,
          body: (schema) => readBody(request, schema),
        })
      }
      return errorResponse(new ApiError(ErrorCode.notFound))
    } catch (err) {
      const apiError = toApiError(err)
      if (apiError.code === 'internal') {
        console.error('internal error', err instanceof Error ? err.name : 'unknown')
      }
      return errorResponse(apiError)
    }
  }

  /** Authenticates a WebSocket upgrade and decides which actor receives it. */
  async function authorizeSocket(request: Request): Promise<SocketTarget> {
    try {
      const url = new URL(request.url)
      const { origin } = originOf(request)
      if (request.headers.get('Origin') !== origin) fail(ErrorCode.forbidden)
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') fail(ErrorCode.badRequest)
      const identity = await authenticate(request)
      if (url.pathname === `${API_PREFIX}/ws/user`) {
        return { ok: true, kind: 'user', id: identity.userId, identity }
      }
      const match = new RegExp(`^${API_PREFIX}/ws/guild/([^/]+)$`).exec(url.pathname)
      if (match) {
        const guildId = id(match[1])
        const role = await dir.guild(guildId).roleOf({ userId: identity.userId })
        if (!role) fail(ErrorCode.forbidden)
        return { ok: true, kind: 'guild', id: guildId, identity }
      }
      fail(ErrorCode.notFound)
    } catch (err) {
      return { ok: false, response: errorResponse(toApiError(err)) }
    }
  }

  return { handle, authorizeSocket }
}

export type Api = ReturnType<typeof createApi>
