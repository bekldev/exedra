import type { z } from 'zod'
import {
  ACCOUNT_PREFIX,
  API_PREFIX,
  AcceptInviteRequest,
  CallStateRequest,
  CloseTracksRequest,
  CommitRequest,
  CreateChannelRequest,
  CreateInviteRequest,
  CreateSpaceRequest,
  DeviceLabelRequest,
  EditMessageRequest,
  ReactRequest,
  ErrorCode,
  FILE_CHUNK_BYTES,
  Id,
  InitGroupRequest,
  JoinDmRequest,
  KeyPackageUpload,
  KeyringPutRequest,
  LinkClaimRequest,
  LinkCreateRequest,
  LinkOptionsRequest,
  LinkVerifyRequest,
  LoginOptionsRequest,
  LoginVerifyRequest,
  MailboxPostRequest,
  MuteRequest,
  ProfileRequest,
  PullTracksRequest,
  PushSubscribeRequest,
  PushTracksRequest,
  RegisterDeviceRequest,
  RegisterOptionsRequest,
  RegisterVerifyRequest,
  RenameChannelRequest,
  RenameSpaceRequest,
  RenegotiateRequest,
  ResetGroupRequest,
  RotateSecretRequest,
  SendMessageRequest,
  SetRoleRequest,
  SpaceAuthRequest,
  SpaceTicketRequest,
  StartUploadRequest,
  UnlockKind,
  UnlockPutRequest,
  RenewKeyRequest,
  fromBase64Url,
  randomId,
} from '@exedra/protocol'
import type { Directory } from './actor.ts'
import type { CoreConfig } from './config.ts'
import { ApiError, fail, toApiError } from './errors.ts'
import {
  API_SECURITY_HEADERS,
  SESSION_COOKIE,
  clearSessionCookie,
  errorResponse,
  json,
  networkPrefix,
  readCookie,
  sessionCookie,
} from './http.ts'
import type { Clock, PasskeyVerifier, SocketAttachment, WebAuthnJsonObject } from './ports.ts'
import {
  type ChallengeToken,
  type MemberToken,
  type SessionToken,
  type TicketToken,
  signToken,
  verifyToken,
} from './tokens.ts'
import { sha256 } from './util.ts'
import { isPushEndpoint, pushContext, pushPublicKey, sealPushAddress } from './webpush.ts'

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

export interface Session {
  accountId: string
  deviceId: string
  sessionId: string
  credentialId: string
}

export interface Member {
  spaceId: string
  memberId: string
  mdid: string
}

export type SocketTarget =
  | {
      ok: true
      kind: 'account' | 'space'
      id: string
      attachment: Omit<SocketAttachment, 'connId'>
    }
  | { ok: false; response: Response }

const MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * none: anonymous, every request costs network budget. secret: proven by a member secret that
 * cannot be guessed, so only failed attempts cost budget; a member with many spaces, or many
 * people behind one address, can still sign in to all of them.
 */
type Auth = 'none' | 'secret' | 'session' | 'member'

interface HandlerContext {
  request: Request
  url: URL
  params: string[]
  session: Session
  member: Member
  origin: string
  rpId: string
  body<T extends z.ZodType>(schema: T): Promise<z.infer<T>>
}

interface Route {
  method: string
  pattern: RegExp
  auth: Auth
  handler: (ctx: HandlerContext) => Promise<Response>
}

function id(value: string | undefined): string {
  const parsed = Id.safeParse(value)
  if (!parsed.success) fail(ErrorCode.badRequest)
  return parsed.data
}

function seqParam(value: string | undefined): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) fail(ErrorCode.badRequest)
  return n
}

function chunkParam(value: string | undefined): number {
  if (!value || !/^\d{1,4}$/.test(value)) fail(ErrorCode.badRequest)
  return Number(value)
}

function optionalInt(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 0) fail(ErrorCode.badRequest)
  return n
}

/** Hash under which the server keeps secrets it must recognise but never needs to know. */
export async function hashSecret(secret: string): Promise<string> {
  let bytes: Uint8Array
  try {
    bytes = fromBase64Url(secret)
  } catch {
    fail(ErrorCode.badRequest)
  }
  return sha256(bytes)
}

export function createApi(deps: ApiDeps) {
  const { directory: dir, verifier, config, clock } = deps
  const key = config.sessionSigningKey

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

  async function issueSession(accountId: string, deviceId: string, sessionId: string) {
    const token = await signToken<SessionToken>(key, {
      p: 'session',
      a: accountId,
      d: deviceId,
      s: sessionId,
      e: clock.now() + config.sessionTtlMs,
    })
    return sessionCookie(token, Math.floor(config.sessionTtlMs / 1000))
  }

  async function authenticateSession(request: Request): Promise<Session> {
    const token = readCookie(request, SESSION_COOKIE)
    if (!token) fail(ErrorCode.unauthorized)
    const session = await verifyToken<SessionToken>(key, token, 'session', clock.now())
    if (!session) fail(ErrorCode.unauthorized)
    const { credentialId } = await dir
      .account(session.a)
      .authorize({ sessionId: session.s, deviceId: session.d })
    return { accountId: session.a, deviceId: session.d, sessionId: session.s, credentialId }
  }

  async function verifyMemberToken(token: string | null, spaceId: string): Promise<Member> {
    if (!token) fail(ErrorCode.unauthorized)
    const payload = await verifyToken<MemberToken>(key, token, 'member', clock.now())
    if (!payload || payload.s !== spaceId) fail(ErrorCode.unauthorized)
    return { spaceId: payload.s, memberId: payload.m, mdid: payload.d }
  }

  function bearer(request: Request): string | null {
    const header = request.headers.get('Authorization')
    if (!header?.startsWith('Bearer ')) return null
    return header.slice(7).trim()
  }

  function networkKey(ctx: RequestContext): Promise<string> {
    return sha256(`exedra-rl:${networkPrefix(ctx.clientIp)}`)
  }

  async function limitAnonymous(ctx: RequestContext): Promise<void> {
    const limiterKey = await networkKey(ctx)
    if (!(await dir.limiter(limiterKey).take({ key: limiterKey }))) fail(ErrorCode.rateLimited)
  }

  async function challengeToken(payload: Omit<ChallengeToken, 'e' | 'c'>) {
    const challenge = randomId(32)
    const token = await signToken<ChallengeToken>(key, {
      ...payload,
      c: challenge,
      e: clock.now() + config.challengeTtlMs,
    })
    return { token, challenge }
  }

  async function openChallenge(token: string, purpose: ChallengeToken['p']) {
    const payload = await verifyToken<ChallengeToken>(key, token, purpose, clock.now())
    if (!payload) fail(ErrorCode.unauthorized)
    return payload
  }

  /** The account signed a commitment to (space id, nonce); check it matches this space. */
  async function checkTicket(ticket: string, spaceId: string, nonce: string): Promise<void> {
    const payload = await verifyToken<TicketToken>(key, ticket, 'ticket', clock.now())
    if (!payload) fail(ErrorCode.unauthorized)
    if (payload.c !== (await sha256(`exedra-space-ticket:${spaceId}:${nonce}`))) {
      fail(ErrorCode.unauthorized)
    }
  }

  const routes: Route[] = []
  const route = (method: string, path: string, auth: Auth, handler: Route['handler']) => {
    const pattern = new RegExp(`^${API_PREFIX}${path.replace(/:[a-z]+/g, '([^/]+)')}$`)
    routes.push({ method, pattern, auth, handler })
  }

  // ---------- Registration and sign-in ----------

  route('POST', '/account/register/options', 'none', async (c) => {
    const body = await c.body(RegisterOptionsRequest)
    const accountId = randomId()
    const deviceId = randomId()
    const { token, challenge } = await challengeToken({ p: 'register', a: accountId, d: deviceId })
    const options = await verifier.registrationOptions({
      rpId: c.rpId,
      rpName: config.rpName,
      userId: accountId,
      userName: body.passkeyName,
      challenge,
    })
    return json({ options, token })
  })

  route('POST', '/account/register/verify', 'none', async (c) => {
    const body = await c.body(RegisterVerifyRequest)
    const t = await openChallenge(body.token, 'register')
    const credential = await verifier.verifyRegistration({
      response: body.response as WebAuthnJsonObject,
      expectedChallenge: t.c,
      expectedOrigin: c.origin,
      expectedRpId: c.rpId,
    })
    const sessionId = randomId()
    await dir.account(t.a!).createAccount({
      accountId: t.a!,
      deviceId: t.d!,
      deviceLabel: body.deviceLabel,
      credential,
      wrappedKey: body.wrappedKey ?? null,
      keyring: body.keyring,
      sessionId,
      sessionExpiresAt: clock.now() + config.sessionTtlMs,
      challengeHash: await sha256(t.c),
    })
    return json(
      { accountId: t.a, deviceId: t.d, newDevice: true, wrappedKey: null, keyEpoch: 0 },
      200,
      {
        'Set-Cookie': await issueSession(t.a!, t.d!, sessionId),
      },
    )
  })

  route('POST', '/account/login/options', 'none', async (c) => {
    await c.body(LoginOptionsRequest)
    const { token, challenge } = await challengeToken({ p: 'login' })
    const options = await verifier.authenticationOptions({ rpId: c.rpId, challenge })
    return json({ options, token })
  })

  route('POST', '/account/login/verify', 'none', async (c) => {
    const body = await c.body(LoginVerifyRequest)
    const t = await openChallenge(body.token, 'login')
    const response = body.response as { id: string; response?: { userHandle?: unknown } }
    const accountId = id(
      typeof response.response?.userHandle === 'string' ? response.response.userHandle : undefined,
    )
    const account = dir.account(accountId)
    const credential = await account.getCredential({ credentialId: response.id }).catch(() => null)
    if (!credential) fail(ErrorCode.unauthorized)
    const { newCounter } = await verifier.verifyAuthentication({
      response: body.response as WebAuthnJsonObject,
      expectedChallenge: t.c,
      expectedOrigin: c.origin,
      expectedRpId: c.rpId,
      credential,
    })
    const sessionId = randomId()
    const result = await account.completeLogin({
      credentialId: credential.id,
      newCounter,
      challengeHash: await sha256(t.c),
      sessionId,
      expiresAt: clock.now() + config.sessionTtlMs,
      deviceId: body.deviceId,
      newDeviceId: randomId(),
    })
    return json({ accountId, ...result }, 200, {
      'Set-Cookie': await issueSession(accountId, result.deviceId, sessionId),
    })
  })

  route('POST', '/account/logout', 'session', async (c) => {
    await dir.account(c.session.accountId).logout({ sessionId: c.session.sessionId })
    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() })
  })

  // ---------- Device linking ----------

  route('POST', '/account/links', 'session', async (c) => {
    const body = await c.body(LinkCreateRequest)
    const linkId = randomId()
    const { expiresAt } = await dir.account(c.session.accountId).createLink({ linkId, ...body })
    return json({ linkId, expiresAt })
  })

  route('POST', '/account/links/:id/claim', 'session', async (c) => {
    const body = await c.body(LinkClaimRequest)
    return json(
      await dir
        .account(c.session.accountId)
        .claimLink({ linkId: id(c.params[0]), proofHash: await hashSecret(body.proof) }),
    )
  })

  route('POST', '/account/link/options', 'none', async (c) => {
    const body = await c.body(LinkOptionsRequest)
    await dir
      .account(body.accountId)
      .checkLink({ linkId: body.linkId, proofHash: await hashSecret(body.proof) })
    const deviceId = randomId()
    const { token, challenge } = await challengeToken({
      p: 'link',
      a: body.accountId,
      d: deviceId,
      l: body.linkId,
    })
    const options = await verifier.registrationOptions({
      rpId: c.rpId,
      rpName: config.rpName,
      userId: body.accountId,
      userName: 'Exedra',
      challenge,
    })
    return json({ options, token })
  })

  route('POST', '/account/link/verify', 'none', async (c) => {
    const body = await c.body(LinkVerifyRequest)
    const t = await openChallenge(body.token, 'link')
    if (t.a !== body.accountId || t.l !== body.linkId) fail(ErrorCode.unauthorized)
    const credential = await verifier.verifyRegistration({
      response: body.response as WebAuthnJsonObject,
      expectedChallenge: t.c,
      expectedOrigin: c.origin,
      expectedRpId: c.rpId,
    })
    const sessionId = randomId()
    const { transfer, keyEpoch } = await dir.account(body.accountId).addLinkedDevice({
      linkId: body.linkId,
      proofHash: await hashSecret(body.proof),
      deviceId: t.d!,
      deviceLabel: '',
      credential,
      sessionId,
      sessionExpiresAt: clock.now() + config.sessionTtlMs,
      challengeHash: await sha256(t.c),
    })
    const result = {
      accountId: body.accountId,
      deviceId: t.d,
      credentialId: credential.id,
      transfer,
      keyEpoch,
    }
    return json(result, 200, {
      'Set-Cookie': await issueSession(body.accountId, t.d!, sessionId),
    })
  })

  // ---------- Account ----------

  route('GET', '/account', 'session', async (c) => {
    const account = await dir
      .account(c.session.accountId)
      .account({ deviceId: c.session.deviceId, credentialId: c.session.credentialId })
    return json({ ...account, pushKey: await pushPublicKey(key) })
  })

  route('DELETE', '/account', 'session', async (c) => {
    await dir.account(c.session.accountId).deleteAccount()
    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() })
  })

  route('PUT', '/account/device-label', 'session', async (c) => {
    const body = await c.body(DeviceLabelRequest)
    await dir
      .account(c.session.accountId)
      .setDeviceLabel({ deviceId: c.session.deviceId, label: body.label })
    return json({ ok: true })
  })

  route('DELETE', '/account/devices/:id', 'session', async (c) => {
    const deviceId = id(c.params[0])
    await dir.account(c.session.accountId).removeDevice({ deviceId })
    const extra: Record<string, string> =
      deviceId === c.session.deviceId ? { 'Set-Cookie': clearSessionCookie() } : {}
    return json({ ok: true }, 200, extra)
  })

  route('PUT', '/account/unlock/:kind', 'session', async (c) => {
    const kind = UnlockKind.safeParse(c.params[0])
    if (!kind.success) fail(ErrorCode.notFound)
    const body = await c.body(UnlockPutRequest)
    const { credentialId, deviceId } = c.session
    return json(
      await dir
        .account(c.session.accountId)
        .setUnlock({ ...body, kind: kind.data, credentialId, deviceId }),
    )
  })

  route('DELETE', '/account/unlock/recovery', 'session', async (c) => {
    await dir.account(c.session.accountId).removeRecovery()
    return json({ ok: true })
  })

  route('POST', '/account/renew-key', 'session', async (c) =>
    json(await dir.account(c.session.accountId).renewKey(await c.body(RenewKeyRequest))),
  )

  route('GET', '/account/keyring', 'session', async (c) =>
    json(await dir.account(c.session.accountId).keyring()),
  )

  route('PUT', '/account/keyring/:id', 'session', async (c) => {
    const body = await c.body(KeyringPutRequest)
    return json(
      await dir.account(c.session.accountId).putKeyringItem({ id: id(c.params[0]), ...body }),
    )
  })

  route('DELETE', '/account/keyring/:id', 'session', async (c) => {
    const epoch = Number(c.url.searchParams.get('epoch') ?? NaN)
    if (!Number.isSafeInteger(epoch)) fail(ErrorCode.badRequest)
    await dir.account(c.session.accountId).deleteKeyringItem({ id: id(c.params[0]), epoch })
    return json({ ok: true })
  })

  route('POST', '/account/space-tickets', 'session', async (c) => {
    const body = await c.body(SpaceTicketRequest)
    await dir.account(c.session.accountId).takeSpaceTicket()
    const ticket = await signToken<TicketToken>(key, {
      p: 'ticket',
      c: body.commitment,
      e: clock.now() + config.ticketTtlMs,
    })
    return json({ ticket })
  })

  // ---------- Spaces: joining and member tokens ----------

  const who = (c: HandlerContext) => ({ memberId: c.member.memberId, mdid: c.member.mdid })
  const space = (c: HandlerContext) => dir.space(c.member.spaceId)

  route('POST', '/s/:id', 'none', async (c) => {
    const spaceId = id(c.params[0])
    const body = await c.body(CreateSpaceRequest)
    await checkTicket(body.ticket, spaceId, body.nonce)
    await dir.space(spaceId).create({
      spaceId,
      kind: body.kind,
      name: body.name,
      ciphersuite: body.ciphersuite,
      member: body.member,
      device: body.device,
      channels: body.channels,
      joinSecretHash: body.joinSecretHash,
    })
    return json({ spaceId })
  })

  route('POST', '/s/:id/auth', 'secret', async (c) => {
    const spaceId = id(c.params[0])
    const body = await c.body(SpaceAuthRequest)
    await dir.space(spaceId).auth({
      memberId: body.memberId,
      secretHash: await hashSecret(body.secret),
      mdid: body.mdid,
    })
    const expiresAt = clock.now() + config.memberTokenTtlMs
    const token = await signToken<MemberToken>(key, {
      p: 'member',
      s: spaceId,
      m: body.memberId,
      d: body.mdid,
      e: expiresAt,
    })
    return json({ token, expiresAt })
  })

  route('POST', '/s/:id/devices', 'secret', async (c) => {
    const body = await c.body(RegisterDeviceRequest)
    await dir.space(id(c.params[0])).registerDevice({
      memberId: body.memberId,
      secretHash: await hashSecret(body.secret),
      device: body.device,
    })
    return json({ ok: true })
  })

  route('GET', '/s/:id/invites/:code', 'none', async (c) =>
    json(
      await dir
        .space(id(c.params[0]))
        .previewInvite({ codeHash: await hashSecret(id(c.params[1])) }),
    ),
  )

  route('POST', '/s/:id/invites/:code', 'none', async (c) => {
    const spaceId = id(c.params[0])
    const body = await c.body(AcceptInviteRequest)
    await checkTicket(body.ticket, spaceId, body.nonce)
    await dir.space(spaceId).acceptInvite({
      codeHash: await hashSecret(id(c.params[1])),
      member: body.member,
      device: body.device,
      proof: body.proof,
    })
    return json({ spaceId })
  })

  route('POST', '/s/:id/join', 'none', async (c) => {
    const spaceId = id(c.params[0])
    const body = await c.body(JoinDmRequest)
    await checkTicket(body.ticket, spaceId, body.nonce)
    await dir.space(spaceId).joinDm({
      joinSecretHash: await hashSecret(body.joinSecret),
      member: body.member,
      device: body.device,
      proof: body.proof,
    })
    return json({ spaceId })
  })

  // ---------- Spaces: members ----------

  route('GET', '/s/:id', 'member', async (c) => json(await space(c).snapshot(who(c))))

  route('PATCH', '/s/:id', 'member', async (c) => {
    const body = await c.body(RenameSpaceRequest)
    await space(c).rename({ ...who(c), name: body.name })
    return json({ ok: true })
  })

  route('DELETE', '/s/:id', 'member', async (c) => {
    await space(c).destroy(who(c))
    return json({ ok: true })
  })

  route('POST', '/s/:id/leave', 'member', async (c) => {
    await space(c).leave(who(c))
    return json({ ok: true })
  })

  route('DELETE', '/s/:id/devices/:id', 'member', async (c) => {
    await space(c).removeDevice({ ...who(c), target: id(c.params[1]) })
    return json({ ok: true })
  })

  route('PUT', '/s/:id/profile', 'member', async (c) => {
    const body = await c.body(ProfileRequest)
    await space(c).setProfile({ ...who(c), profile: body.profile })
    return json({ ok: true })
  })

  route('PUT', '/s/:id/secret', 'member', async (c) => {
    const body = await c.body(RotateSecretRequest)
    await space(c).rotateSecret({ ...who(c), ...body })
    return json({ ok: true })
  })

  route('PUT', '/s/:id/push', 'member', async (c) => {
    const body = await c.body(PushSubscribeRequest)
    if (!isPushEndpoint(body.endpoint, config.pushHosts)) fail(ErrorCode.badRequest)
    const context = pushContext(c.member.spaceId, c.member.mdid)
    const address = await sealPushAddress(key, context, { ...body, origin: c.origin })
    await space(c).setPush({ ...who(c), address })
    return json({ ok: true })
  })

  route('DELETE', '/s/:id/push', 'member', async (c) => {
    await space(c).setPush({ ...who(c), address: null })
    return json({ ok: true })
  })

  route('PUT', '/s/:id/mute', 'member', async (c) => {
    const body = await c.body(MuteRequest)
    await space(c).setMute({ ...who(c), ...body })
    return json({ ok: true })
  })

  route('PATCH', '/s/:id/members/:id', 'member', async (c) => {
    const body = await c.body(SetRoleRequest)
    await space(c).setRole({ ...who(c), targetId: id(c.params[1]), role: body.role })
    return json({ ok: true })
  })

  route('DELETE', '/s/:id/members/:id', 'member', async (c) => {
    await space(c).kick({ ...who(c), targetId: id(c.params[1]) })
    return json({ ok: true })
  })

  route('POST', '/s/:id/invites', 'member', async (c) => {
    const body = await c.body(CreateInviteRequest)
    return json(await space(c).createInvite({ ...who(c), ...body }))
  })

  route('POST', '/s/:id/channels', 'member', async (c) => {
    const body = await c.body(CreateChannelRequest)
    await space(c).createChannel({
      ...who(c),
      channelId: body.id,
      kind: body.kind,
      name: body.name,
    })
    return json({ channelId: body.id })
  })

  route('PATCH', '/s/:id/channels/:id', 'member', async (c) => {
    const body = await c.body(RenameChannelRequest)
    await space(c).renameChannel({ ...who(c), channelId: id(c.params[1]), name: body.name })
    return json({ ok: true })
  })

  route('DELETE', '/s/:id/channels/:id', 'member', async (c) => {
    await space(c).deleteChannel({ ...who(c), channelId: id(c.params[1]) })
    return json({ ok: true })
  })

  route('POST', '/s/:id/mailbox', 'member', async (c) => {
    const body = await c.body(MailboxPostRequest)
    await space(c).postMailbox({ ...who(c), to: body.to, data: body.data })
    return json({ ok: true })
  })

  route('GET', '/s/:id/mailbox', 'member', async (c) => json(await space(c).listMailbox(who(c))))

  route('DELETE', '/s/:id/mailbox/:n', 'member', async (c) => {
    await space(c).deleteMailbox({ ...who(c), id: seqParam(c.params[1]) })
    return json({ ok: true })
  })

  // ---------- Spaces: MLS group ----------

  route('POST', '/s/:id/key-packages', 'member', async (c) => {
    const body = await c.body(KeyPackageUpload)
    return json(
      await space(c).uploadKeyPackages({
        ...who(c),
        keyPackages: body.keyPackages,
        replace: body.replace === true,
      }),
    )
  })

  route('GET', '/s/:id/key-packages', 'member', async (c) =>
    json(await space(c).keyPackageCounts(who(c))),
  )

  route('GET', '/s/:id/welcomes', 'member', async (c) => json(await space(c).listWelcomes(who(c))))

  route('DELETE', '/s/:id/welcomes/:n', 'member', async (c) => {
    await space(c).deleteWelcome({ ...who(c), id: seqParam(c.params[1]) })
    return json({ ok: true })
  })

  route('GET', '/s/:id/handshake', 'member', async (c) =>
    json(await space(c).handshake({ ...who(c), after: optionalInt(c.url, 'after') ?? 0 })),
  )

  route('POST', '/s/:id/init', 'member', async (c) => {
    const body = await c.body(InitGroupRequest)
    return json(await space(c).initGroup({ ...who(c), ...body }))
  })

  route('POST', '/s/:id/sync', 'member', async (c) => json(await space(c).sync(who(c))))

  route('POST', '/s/:id/commit', 'member', async (c) => {
    const body = await c.body(CommitRequest)
    return json(await space(c).commit({ ...who(c), ...body }))
  })

  route('POST', '/s/:id/reset', 'member', async (c) => {
    const body = await c.body(ResetGroupRequest)
    return json(await space(c).resetGroup({ ...who(c), ciphersuite: body.ciphersuite }))
  })

  route('POST', '/s/:id/rejoin', 'member', async (c) => json(await space(c).rejoin(who(c))))

  // ---------- Channels ----------

  /** Checks membership with the space before a channel actor is involved. */
  async function channel(c: HandlerContext, keyIndex?: number) {
    const channelId = id(c.params[1])
    const access = await space(c).authorizeChannel({ ...who(c), channelId, keyIndex })
    return {
      actor: dir.channel(channelId),
      caller: { spaceId: c.member.spaceId, ...who(c) },
      role: access.role,
    }
  }

  route('GET', '/s/:id/c/:id/messages', 'member', async (c) => {
    const ch = await channel(c)
    return json(
      await ch.actor.list({
        ...ch.caller,
        before: optionalInt(c.url, 'before'),
        after: optionalInt(c.url, 'after'),
        limit: optionalInt(c.url, 'limit') ?? 50,
      }),
    )
  })

  route('POST', '/s/:id/c/:id/messages', 'member', async (c) => {
    const body = await c.body(SendMessageRequest)
    const ch = await channel(c, body.keyIndex)
    return json(await ch.actor.send({ ...ch.caller, ...body }))
  })

  route('PUT', '/s/:id/c/:id/messages/:seq', 'member', async (c) => {
    const body = await c.body(EditMessageRequest)
    const ch = await channel(c, body.keyIndex)
    await ch.actor.edit({ ...ch.caller, seq: seqParam(c.params[2]), ...body })
    return json({ ok: true })
  })

  route('DELETE', '/s/:id/c/:id/messages/:seq', 'member', async (c) => {
    const ch = await channel(c)
    await ch.actor.deleteMessage({ ...ch.caller, seq: seqParam(c.params[2]), role: ch.role })
    return json({ ok: true })
  })

  route('GET', '/s/:id/c/:id/changes', 'member', async (c) => {
    const ch = await channel(c)
    return json(await ch.actor.changes({ ...ch.caller, after: optionalInt(c.url, 'after') }))
  })

  route('PUT', '/s/:id/c/:id/messages/:seq/reaction', 'member', async (c) => {
    const reaction = await c.body(ReactRequest)
    const ch = await channel(c, reaction.keyIndex)
    await ch.actor.react({ ...ch.caller, seq: seqParam(c.params[2]), reaction })
    return json({ ok: true })
  })

  route('DELETE', '/s/:id/c/:id/messages/:seq/reaction', 'member', async (c) => {
    const ch = await channel(c)
    await ch.actor.react({ ...ch.caller, seq: seqParam(c.params[2]), reaction: null })
    return json({ ok: true })
  })

  // ---------- Files ----------

  route('POST', '/s/:id/c/:id/files', 'member', async (c) => {
    const body = await c.body(StartUploadRequest)
    const ch = await channel(c)
    await ch.actor.startUpload({ ...ch.caller, ...body })
    return json({ ok: true })
  })

  route('PUT', '/s/:id/c/:id/files/:id/:n', 'member', async (c) => {
    const fileId = id(c.params[2])
    const n = chunkParam(c.params[3])
    if (Number(c.request.headers.get('Content-Length') ?? '0') > FILE_CHUNK_BYTES) {
      fail(ErrorCode.badRequest)
    }
    const data = new Uint8Array(await c.request.arrayBuffer())
    if (data.length > FILE_CHUNK_BYTES) fail(ErrorCode.badRequest)
    const ch = await channel(c)
    await ch.actor.authorizeUpload({ ...ch.caller, id: fileId })
    await dir.file(fileId).put({ n, data })
    return json({ ok: true })
  })

  route('GET', '/s/:id/c/:id/files/:id/:n', 'member', async (c) => {
    const fileId = id(c.params[2])
    const n = chunkParam(c.params[3])
    const ch = await channel(c)
    await ch.actor.authorizeDownload({ ...ch.caller, id: fileId })
    const data = await dir.file(fileId).get({ n })
    return new Response(data as Uint8Array<ArrayBuffer>, {
      headers: {
        ...API_SECURITY_HEADERS,
        'Content-Type': 'application/octet-stream',
        // A chunk never changes, and what the browser keeps is encrypted.
        'Cache-Control': 'private, max-age=2592000, immutable',
      },
    })
  })

  route('DELETE', '/s/:id/c/:id/files/:id', 'member', async (c) => {
    const ch = await channel(c)
    await ch.actor.cancelUpload({ ...ch.caller, id: id(c.params[2]) })
    return json({ ok: true })
  })

  // ---------- Calls ----------

  route('POST', '/s/:id/c/:id/call/join', 'member', async (c) => {
    const ch = await channel(c)
    return json(await ch.actor.callJoin(ch.caller))
  })

  route('POST', '/s/:id/c/:id/call/push', 'member', async (c) => {
    const body = await c.body(PushTracksRequest)
    const ch = await channel(c)
    return json(await ch.actor.callPush({ ...ch.caller, ...body }))
  })

  route('POST', '/s/:id/c/:id/call/pull', 'member', async (c) => {
    const body = await c.body(PullTracksRequest)
    const ch = await channel(c)
    return json(await ch.actor.callPull({ ...ch.caller, ...body }))
  })

  route('POST', '/s/:id/c/:id/call/renegotiate', 'member', async (c) => {
    const body = await c.body(RenegotiateRequest)
    const ch = await channel(c)
    await ch.actor.callRenegotiate({ ...ch.caller, sdp: body.sdp })
    return json({ ok: true })
  })

  route('POST', '/s/:id/c/:id/call/close', 'member', async (c) => {
    const body = await c.body(CloseTracksRequest)
    const ch = await channel(c)
    return json(await ch.actor.callClose({ ...ch.caller, ...body }))
  })

  route('POST', '/s/:id/c/:id/call/state', 'member', async (c) => {
    const body = await c.body(CallStateRequest)
    const ch = await channel(c)
    await ch.actor.callUpdate({ ...ch.caller, ...body })
    return json({ ok: true })
  })

  route('POST', '/s/:id/c/:id/call/heartbeat', 'member', async (c) => {
    const ch = await channel(c)
    return json(await ch.actor.callHeartbeat(ch.caller))
  })

  route('POST', '/s/:id/c/:id/call/leave', 'member', async (c) => {
    const ch = await channel(c)
    await ch.actor.callLeave(ch.caller)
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

  const noSession: Session = { accountId: '', deviceId: '', sessionId: '', credentialId: '' }
  const noMember: Member = { spaceId: '', memberId: '', mdid: '' }

  async function handle(request: Request, ctx: RequestContext): Promise<Response> {
    try {
      const url = new URL(request.url)
      const { origin, rpId } = originOf(request)
      for (const r of routes) {
        if (r.method !== request.method) continue
        const match = r.pattern.exec(url.pathname)
        if (!match) continue
        checkOrigin(request, origin)
        const params = match.slice(1)
        let session = noSession
        let member = noMember
        let secretLimit: string | null = null
        if (r.auth === 'session') {
          session = await authenticateSession(request)
        } else if (r.auth === 'member') {
          member = await verifyMemberToken(bearer(request), id(params[0]))
        } else if (r.auth === 'secret') {
          secretLimit = await networkKey(ctx)
          if (!(await dir.limiter(secretLimit).check({ key: secretLimit }))) {
            fail(ErrorCode.rateLimited)
          }
        } else {
          await limitAnonymous(ctx)
        }
        try {
          return await r.handler({
            request,
            url,
            params,
            session,
            member,
            origin,
            rpId,
            body: (schema) => readBody(request, schema),
          })
        } catch (err) {
          const code = toApiError(err).code
          if (secretLimit && (code === ErrorCode.unauthorized || code === ErrorCode.notFound)) {
            await dir.limiter(secretLimit).take({ key: secretLimit })
          }
          throw err
        }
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
      if (url.pathname === `${ACCOUNT_PREFIX}/ws`) {
        const session = await authenticateSession(request)
        return {
          ok: true,
          kind: 'account',
          id: session.accountId,
          attachment: { subject: session.accountId, device: session.deviceId },
        }
      }
      const match = new RegExp(`^${API_PREFIX}/s/([^/]+)/ws$`).exec(url.pathname)
      if (match) {
        const spaceId = id(match[1])
        const member = await verifyMemberToken(url.searchParams.get('token'), spaceId)
        const allowed = await dir
          .space(spaceId)
          .canConnect({ memberId: member.memberId, mdid: member.mdid })
        if (!allowed) fail(ErrorCode.forbidden)
        return {
          ok: true,
          kind: 'space',
          id: spaceId,
          attachment: { subject: member.memberId, device: member.mdid },
        }
      }
      fail(ErrorCode.notFound)
    } catch (err) {
      return { ok: false, response: errorResponse(toApiError(err)) }
    }
  }

  /** True for paths that `authorizeSocket` handles. */
  function isSocketPath(pathname: string): boolean {
    return pathname === `${ACCOUNT_PREFIX}/ws` || /^\/api\/v\d+\/s\/[^/]+\/ws$/.test(pathname)
  }

  return { handle, authorizeSocket, isSocketPath }
}

export type Api = ReturnType<typeof createApi>
