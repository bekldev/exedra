import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import {
  type AccountResponse,
  type KeyringRoot,
  type SessionStarted,
  encodeJson,
} from '@exedra/protocol'
import {
  type LinkTarget,
  PRF_SALT,
  accountKeys,
  createAccountKey,
  linkProof,
  openLinkTransfer,
  openRecovery,
  randomKey,
  unwrapAccountKey,
  wrapAccountKey,
} from '@exedra/crypto'
import { api, isApiError, onUnauthorized } from './api.ts'
import { SecureStore } from './db.ts'
import { deviceLabel } from './device.ts'
import { Engine } from './engine.ts'
import { dropSubscription, resetPushChoice } from './push.ts'
import { emptyState, store } from './store.ts'

type CreationOptions = Parameters<typeof startRegistration>[0]['optionsJSON']
type RequestOptions = Parameters<typeof startAuthentication>[0]['optionsJSON']
type CreateOverride = NonNullable<Parameters<typeof startRegistration>[0]['overrideCreateOptions']>
type GetOverride = NonNullable<Parameters<typeof startAuthentication>[0]['overrideGetOptions']>
type RawCreate = Parameters<CreateOverride>[0]
type RawGet = Parameters<GetOverride>[0]

/** What this browser remembers about its account. The account key is encrypted at rest. */
interface LocalAccount {
  accountId: string
  deviceId: string
  accountKey: Uint8Array | null
}

const ACCOUNT_SLOT = 'account'

let engine: Engine | null = null
let db: SecureStore | null = null

export function currentEngine(): Engine | null {
  return engine
}

async function openDb(): Promise<SecureStore> {
  db ??= await SecureStore.open()
  return db
}

// ---------- PRF: the passkey derives the key that wraps the account key ----------

const salt = PRF_SALT as Uint8Array<ArrayBuffer>

function withPrfCreate(options: RawCreate, userName: string | null): RawCreate {
  const publicKey = options.publicKey!
  return {
    ...options,
    publicKey: {
      ...publicKey,
      // The server only sees a neutral name; the passkey manager shows the real one.
      user: userName
        ? { ...publicKey.user, name: userName, displayName: userName }
        : publicKey.user,
      extensions: { ...publicKey.extensions, prf: { eval: { first: salt } } },
    },
  }
}

function withPrfGet(options: RawGet): RawGet {
  const publicKey = options.publicKey!
  return {
    ...options,
    publicKey: {
      ...publicKey,
      extensions: { ...publicKey.extensions, prf: { eval: { first: salt } } },
    },
  }
}

interface PrfResults {
  prf?: { enabled?: boolean; results?: { first?: ArrayBuffer | Uint8Array } }
}

function prfOutput(results: unknown): Uint8Array | null {
  const first = (results as PrfResults | undefined)?.prf?.results?.first
  if (!first) return null
  return first instanceof Uint8Array ? first : new Uint8Array(first)
}

/** The PRF output must never reach the server. */
function stripPrf<T extends { clientExtensionResults: object }>(response: T): T {
  const { prf: _prf, ...rest } = response.clientExtensionResults as Record<string, unknown>
  return { ...response, clientExtensionResults: rest }
}

/**
 * Some authenticators enable PRF at registration but only evaluate it on use. This asks the new
 * passkey once more, locally; the server is not involved.
 */
async function evaluatePrf(rawId: string): Promise<Uint8Array | null> {
  try {
    const id = Uint8Array.from(atob(rawId.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0),
    )
    const credential = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: salt } } },
      },
    })) as PublicKeyCredential | null
    return credential ? prfOutput(credential.getClientExtensionResults()) : null
  } catch {
    return null
  }
}

async function registrationPrf(response: Awaited<ReturnType<typeof startRegistration>>) {
  const direct = prfOutput(response.clientExtensionResults)
  if (direct) return direct
  const enabled = (response.clientExtensionResults as PrfResults).prf?.enabled === true
  return enabled ? evaluatePrf(response.rawId) : null
}

// ---------- Local state ----------

/** Records the signed-in account. Anything from another account or device is wiped first. */
async function adoptLocal(
  accountId: string,
  deviceId: string,
  accountKey: Uint8Array | null,
): Promise<Uint8Array | null> {
  const local = await openDb()
  const known = await local.get<LocalAccount>(ACCOUNT_SLOT)
  const sameAccount = known?.accountId === accountId
  if (!known || !sameAccount || known.deviceId !== deviceId) {
    if (known) await dropSubscription()
    await local.deletePrefix('')
  }
  const key = accountKey ?? (sameAccount ? (known?.accountKey ?? null) : null)
  await local.put(ACCOUNT_SLOT, { accountId, deviceId, accountKey: key } satisfies LocalAccount)
  return key
}

function resetState(phase: 'signedOut' | 'locked'): void {
  store.set({ phase, ...emptyState })
}

async function startEngine(accountKey: Uint8Array, account?: AccountResponse): Promise<void> {
  store.set({ phase: 'starting' })
  const acc = account ?? (await api.get<AccountResponse>(''))
  engine?.stop()
  engine = await Engine.start(await openDb(), accountKey, acc)
  store.set({ phase: 'ready' })
}

/** Checks for an existing session when the app loads. */
export async function bootstrap(): Promise<void> {
  onUnauthorized(() => {
    if (store.get().phase === 'ready' || store.get().phase === 'locked') {
      engine?.stop()
      engine = null
      resetState('signedOut')
    }
  })
  try {
    const account = await api.get<AccountResponse>('')
    const key = await adoptLocal(account.accountId, account.deviceId, null)
    if (!key) {
      resetState('locked')
      return
    }
    await startEngine(key, account)
  } catch (err) {
    if (isApiError(err, 'unauthorized')) store.set({ phase: 'signedOut' })
    else store.set({ phase: 'signedOut', notice: 'error.generic' })
  }
}

export async function register(displayName: string): Promise<void> {
  const { options, token } = await api.post<{ options: unknown; token: string }>(
    '/register/options',
    { passkeyName: 'Exedra' },
  )
  const response = await startRegistration({
    optionsJSON: options as CreationOptions,
    overrideCreateOptions: (o) => withPrfCreate(o, displayName),
  })
  const prf = await registrationPrf(response)
  const accountKey = createAccountKey()
  const keys = accountKeys(accountKey)
  const rootId = keys.itemId('root')
  const root: KeyringRoot = { v: 2, t: 'root', displayName, seed: randomKey(), verified: {} }
  const res = await api.post<SessionStarted>('/register/verify', {
    token,
    response: stripPrf(response),
    deviceLabel: await keys.sealLabel(deviceLabel()),
    ...(prf ? { wrappedKey: await wrapAccountKey(prf, accountKey, response.id) } : {}),
    keyring: [{ id: rootId, data: await keys.sealItem(rootId, encodeJson(root)) }],
  })
  await adoptLocal(res.accountId, res.deviceId, accountKey)
  resetPushChoice()
  if (!prf) store.set({ notice: 'notice.noPrf' })
  await startEngine(accountKey)
}

export async function login(): Promise<void> {
  const { options, token } = await api.post<{ options: unknown; token: string }>(
    '/login/options',
    {},
  )
  const response = await startAuthentication({
    optionsJSON: options as RequestOptions,
    overrideGetOptions: withPrfGet,
  })
  const prf = prfOutput(response.clientExtensionResults)
  const local = await openDb()
  const known = await local.get<LocalAccount>(ACCOUNT_SLOT)
  const keep = known && known.accountId === response.response.userHandle
  const res = await api.post<SessionStarted>('/login/verify', {
    token,
    response: stripPrf(response),
    ...(keep ? { deviceId: known.deviceId } : {}),
  })
  let accountKey: Uint8Array | null = null
  if (prf && res.wrappedKey) {
    accountKey = await unwrapAccountKey(prf, res.wrappedKey, response.id).catch(() => null)
  }
  accountKey = await adoptLocal(res.accountId, res.deviceId, accountKey)
  if (!accountKey) {
    resetState('locked')
    return
  }
  // A passkey that can derive keys but has no wrapped copy yet gets one now.
  if (prf && !res.wrappedKey) {
    const data = await wrapAccountKey(prf, accountKey, response.id)
    await api.put('/wrapped-key', { data }).catch(() => undefined)
  }
  if (res.newDevice) {
    const label = await accountKeys(accountKey).sealLabel(deviceLabel())
    await api.put('/device-label', { label }).catch(() => undefined)
  }
  await startEngine(accountKey)
}

/** Registers this browser as a new device of the account that created the link. */
export async function linkThisDevice(target: LinkTarget): Promise<void> {
  const body = {
    accountId: target.accountId,
    linkId: target.linkId,
    proof: linkProof(target.secret),
  }
  const { options, token } = await api.post<{ options: unknown; token: string }>(
    '/link/options',
    body,
  )
  const response = await startRegistration({
    optionsJSON: options as CreationOptions,
    overrideCreateOptions: (o) => withPrfCreate(o, null),
  })
  const prf = await registrationPrf(response)
  const res = await api.post<{ accountId: string; deviceId: string; transfer: string }>(
    '/link/verify',
    { ...body, token, response: stripPrf(response) },
  )
  const accountKey = await openLinkTransfer(target.secret, target.accountId, res.transfer)
  await adoptLocal(res.accountId, res.deviceId, accountKey)
  const keys = accountKeys(accountKey)
  await api.put('/device-label', { label: await keys.sealLabel(deviceLabel()) })
  if (prf)
    await api.put('/wrapped-key', { data: await wrapAccountKey(prf, accountKey, response.id) })
  else store.set({ notice: 'notice.noPrf' })
  await startEngine(accountKey)
}

/** A signed-in device without the account key takes it from a link made on another device. */
export async function unlockWithLink(target: LinkTarget): Promise<void> {
  const account = await api.get<AccountResponse>('')
  if (account.accountId !== target.accountId) throw new Error('other_account')
  const res = await api.post<{ transfer: string }>(`/links/${target.linkId}/claim`, {
    proof: linkProof(target.secret),
  })
  await finishUnlock(account, await openLinkTransfer(target.secret, target.accountId, res.transfer))
}

/** A signed-in device without the account key opens it with the recovery code. */
export async function unlockWithRecoveryCode(code: string): Promise<void> {
  const account = await api.get<AccountResponse>('')
  if (!account.recoveryKey) throw new Error('no_recovery_code')
  const accountKey = await openRecovery(code, account.accountId, account.recoveryKey).catch(() => {
    throw new Error('wrong_recovery_code')
  })
  await finishUnlock(account, accountKey)
}

async function finishUnlock(account: AccountResponse, accountKey: Uint8Array): Promise<void> {
  await adoptLocal(account.accountId, account.deviceId, accountKey)
  const own = account.devices.find((d) => d.id === account.deviceId)
  if (own && !own.label) {
    await api.put('/device-label', {
      label: await accountKeys(accountKey).sealLabel(deviceLabel()),
    })
  }
  await startEngine(accountKey, account)
}

/** Signs out and removes the account key and all space data from this browser. */
export async function logout(): Promise<void> {
  await api.post('/logout').catch(() => undefined)
  await dropSubscription()
  engine?.stop()
  engine = null
  const local = await openDb()
  const known = await local.get<LocalAccount>(ACCOUNT_SLOT)
  await local.deletePrefix('')
  // Remembering the device id lets this browser keep its pseudonyms when signing in again.
  if (known) {
    await local.put(ACCOUNT_SLOT, { ...known, accountKey: null } satisfies LocalAccount)
  }
  resetState('signedOut')
}

/** Deletes the account on the server and every local record in this browser. */
export async function deleteAccount(): Promise<void> {
  await dropSubscription()
  if (engine) await engine.deleteAccount()
  else {
    await api.del('')
    await (await openDb()).wipe()
  }
  engine = null
  db = null
  resetState('signedOut')
}

/** Removes this device's local keys after it was unlinked. */
export async function forgetThisDevice(): Promise<void> {
  await dropSubscription()
  if (engine) await engine.wipeLocal()
  else await (await openDb()).wipe()
  engine = null
  db = null
  resetState('signedOut')
}
