import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type { MeResponse } from '@exedra/protocol'
import { hashLinkSecret } from '@exedra/crypto'
import { api, isApiError, onUnauthorized } from './api.ts'
import { SecureStore } from './db.ts'
import { deviceLabel } from './device.ts'
import { Engine } from './engine.ts'
import { store } from './store.ts'

let engine: Engine | null = null
let db: SecureStore | null = null

export function currentEngine(): Engine | null {
  return engine
}

async function openDb(): Promise<SecureStore> {
  db ??= await SecureStore.open()
  return db
}

async function startEngine(): Promise<void> {
  store.set({ phase: 'starting' })
  const me = await api.get<MeResponse>('/me')
  engine = await Engine.start(await openDb(), me)
  store.set({ phase: 'ready' })
}

/** Checks for an existing session when the app loads. */
export async function bootstrap(): Promise<void> {
  onUnauthorized(() => {
    if (store.get().phase === 'ready') {
      engine?.stop()
      engine = null
      store.set({ phase: 'signedOut', me: null, guilds: {}, messages: {} })
    }
  })
  try {
    await startEngine()
  } catch (err) {
    if (isApiError(err, 'unauthorized')) store.set({ phase: 'signedOut' })
    else store.set({ phase: 'signedOut', notice: 'error.generic' })
  }
}

export async function register(displayName: string): Promise<void> {
  const { options, token } = await api.post<{ options: unknown; token: string }>(
    '/auth/register/options',
    {
      displayName,
    },
  )
  const response = await startRegistration({
    optionsJSON: options as Parameters<typeof startRegistration>[0]['optionsJSON'],
  })
  await api.post('/auth/register/verify', { token, response, deviceLabel: deviceLabel() })
  const local = await openDb()
  await local.deletePrefix('')
  await startEngine()
}

export async function login(): Promise<void> {
  const { options, token } = await api.post<{ options: unknown; token: string }>(
    '/auth/login/options',
    {},
  )
  const response = await startAuthentication({
    optionsJSON: options as Parameters<typeof startAuthentication>[0]['optionsJSON'],
  })
  const local = await openDb()
  const known = await local.get<{ deviceId: string; userId: string }>('device')
  const userHandle = (response.response as { userHandle?: string }).userHandle
  const keep = known && known.userId === userHandle ? { deviceId: known.deviceId } : {}
  await api.post('/auth/login/verify', { token, response, deviceLabel: deviceLabel(), ...keep })
  await startEngine()
}

export async function linkThisDevice(target: {
  userId: string
  linkId: string
  secret: string
}): Promise<void> {
  const { options, token } = await api.post<{ options: unknown; token: string }>(
    '/link/options',
    target,
  )
  const response = await startRegistration({
    optionsJSON: options as Parameters<typeof startRegistration>[0]['optionsJSON'],
  })
  await api.post('/link/verify', { ...target, token, response, deviceLabel: deviceLabel() })
  const local = await openDb()
  await local.deletePrefix('')
  await startEngine()
}

export async function createLinkWithSecret(
  secret: string,
): Promise<{ linkId: string; expiresAt: number }> {
  return api.post<{ linkId: string; expiresAt: number }>('/me/links', {
    secretHash: await hashLinkSecret(secret),
  })
}

export async function logout(): Promise<void> {
  await api.post('/auth/logout').catch(() => undefined)
  engine?.stop()
  engine = null
  store.set({ phase: 'signedOut', me: null, guilds: {}, messages: {}, status: {}, unread: {} })
}

/** Deletes the account on the server and every local record in this browser. */
export async function deleteAccount(): Promise<void> {
  await api.del('/me')
  if (engine) await engine.wipeLocal()
  else await (await openDb()).wipe()
  engine = null
  db = null
  store.set({
    phase: 'signedOut',
    me: null,
    guilds: {},
    messages: {},
    status: {},
    unread: {},
    verified: {},
  })
}

/** Removes this device's local keys and history after it was unlinked. */
export async function forgetThisDevice(): Promise<void> {
  if (engine) await engine.wipeLocal()
  engine = null
  db = null
  store.set({
    phase: 'signedOut',
    me: null,
    guilds: {},
    messages: {},
    status: {},
    unread: {},
    verified: {},
  })
}
