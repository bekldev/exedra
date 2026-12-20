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
  isLegacyCopy,
  linkProof,
  openAccountKey,
  openLinkTransfer,
  openRecovery,
  passkeySecret,
  randomBytes,
  randomKey,
  recoverySecret,
  sealAccountKey,
  unlockKeys,
  unwrapAccountKey,
} from '@exedra/crypto'
import { api, isApiError, onUnauthorized } from './api.ts'
import { SecureStore } from './db.ts'
import { deviceLabel } from './device.ts'
import { Engine, type UsedUnlock } from './engine.ts'
import { dropSubscription, resetPushChoice } from './push.ts'
import { emptyState, store } from './store.ts'
import { RECOVERY, openDeviceCopy, passkeyName } from './unlock.ts'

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
  /** Both missing in records from before account keys could be renewed. */
  keyEpoch?: number
  deviceSecret?: Uint8Array | null
}

interface KnownKey {
  accountKey: Uint8Array
  keyEpoch: number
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
async function adoptLocal(accountId: string, deviceId: string, key?: KnownKey): Promise<void> {
  const local = await openDb()
  const known = await local.get<LocalAccount>(ACCOUNT_SLOT)
  const sameAccount = known?.accountId === accountId
  const sameDevice = sameAccount && known.deviceId === deviceId
  if (!sameDevice) {
    if (known) await dropSubscription()
    await local.deletePrefix('')
  }
  await local.put(ACCOUNT_SLOT, {
    accountId,
    deviceId,
    accountKey: key?.accountKey ?? (sameAccount ? known.accountKey : null),
    keyEpoch: key?.keyEpoch ?? (sameAccount ? (known.keyEpoch ?? 0) : 0),
    deviceSecret: (sameDevice && known.deviceSecret) || randomBytes(32),
  } satisfies LocalAccount)
}

async function updateLocal(change: Partial<LocalAccount>): Promise<void> {
  const local = await openDb()
  const known = await local.get<LocalAccount>(ACCOUNT_SLOT)
  if (known) await local.put(ACCOUNT_SLOT, { ...known, ...change } satisfies LocalAccount)
}

function resetState(phase: 'signedOut' | 'locked'): void {
  store.set({ phase, ...emptyState })
}

/** The account key was renewed elsewhere, and this device has no way to open the new one. */
async function lock(): Promise<void> {
  engine?.stop()
  engine = null
  await updateLocal({ accountKey: null })
  resetState('locked')
}

/** Starts the app with the key this device has, or with the renewed one sealed for it. */
async function start(used: UsedUnlock[] = [], account?: AccountResponse): Promise<void> {
  const acc = account ?? (await api.get<AccountResponse>(''))
  const db = await openDb()
  const local = await db.get<LocalAccount>(ACCOUNT_SLOT)
  const deviceSecret = local?.deviceSecret
  const epoch = local?.keyEpoch ?? 0
  let accountKey = epoch === acc.keyEpoch ? (local?.accountKey ?? null) : null
  if (!accountKey && deviceSecret && acc.keyEpoch >= epoch) {
    accountKey = await openDeviceCopy(acc, deviceSecret)
    if (accountKey) await updateLocal({ accountKey, keyEpoch: acc.keyEpoch })
  }
  if (!accountKey || !deviceSecret) {
    await lock()
    return
  }
  store.set({ phase: 'starting' })
  engine?.stop()
  const secrets = { accountKey, keyEpoch: acc.keyEpoch, deviceSecret }
  const hooks = {
    saveKey: (accountKey: Uint8Array, keyEpoch: number) => updateLocal({ accountKey, keyEpoch }),
    locked: lock,
  }
  engine = await Engine.start(db, secrets, acc, hooks, used)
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
    await adoptLocal(account.accountId, account.deviceId)
    await start([], account)
  } catch (err) {
    if (store.get().phase === 'locked') return
    if (isApiError(err, 'unauthorized')) store.set({ phase: 'signedOut' })
    else store.set({ phase: 'signedOut', notice: 'error.generic' })
  }
}

function passkeyUnlock(prf: Uint8Array, credentialId: string): UsedUnlock {
  return { kind: 'passkey', name: passkeyName(credentialId), secret: passkeySecret(prf) }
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
  const passkey = prf ? passkeyUnlock(prf, response.id) : null
  const accountKey = createAccountKey()
  const keys = accountKeys(accountKey)
  const rootId = keys.itemId('root')
  const root: KeyringRoot = { v: 2, t: 'root', displayName, seed: randomKey(), verified: {} }
  const res = await api.post<SessionStarted>('/register/verify', {
    token,
    response: stripPrf(response),
    deviceLabel: await keys.sealLabel(deviceLabel()),
    ...(passkey
      ? {
          wrappedKey: await sealAccountKey(
            await unlockKeys(passkey.secret),
            { name: passkey.name, epoch: 0 },
            accountKey,
          ),
        }
      : {}),
    keyring: [{ id: rootId, data: await keys.sealItem(rootId, encodeJson(root)) }],
  })
  await adoptLocal(res.accountId, res.deviceId, { accountKey, keyEpoch: res.keyEpoch })
  resetPushChoice()
  if (!passkey) store.set({ notice: 'notice.noPrf' })
  await start(passkey ? [passkey] : [])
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
  const passkey = prf ? passkeyUnlock(prf, response.id) : null
  let key: KnownKey | undefined
  if (prf && passkey && res.wrappedKey) {
    const address = { name: passkey.name, epoch: res.keyEpoch }
    const accountKey = await (
      isLegacyCopy(res.wrappedKey)
        ? unwrapAccountKey(prf, res.wrappedKey, response.id)
        : openAccountKey(passkey.secret, address, res.wrappedKey)
    ).catch(() => null)
    if (accountKey) key = { accountKey, keyEpoch: res.keyEpoch }
  }
  await adoptLocal(res.accountId, res.deviceId, key)
  await start(passkey ? [passkey] : [])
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
  const res = await api.post<{
    accountId: string
    deviceId: string
    transfer: string
    keyEpoch: number
  }>('/link/verify', { ...body, token, response: stripPrf(response) })
  const accountKey = await openLinkTransfer(target.secret, target.accountId, res.transfer)
  await adoptLocal(res.accountId, res.deviceId, { accountKey, keyEpoch: res.keyEpoch })
  if (!prf) store.set({ notice: 'notice.noPrf' })
  await start(prf ? [passkeyUnlock(prf, response.id)] : [])
}

/** A signed-in device without the account key takes it from a link made on another device. */
export async function unlockWithLink(target: LinkTarget): Promise<void> {
  const account = await api.get<AccountResponse>('')
  if (account.accountId !== target.accountId) throw new Error('other_account')
  const res = await api.post<{ transfer: string; keyEpoch: number }>(
    `/links/${target.linkId}/claim`,
    {
      proof: linkProof(target.secret),
    },
  )
  const accountKey = await openLinkTransfer(target.secret, target.accountId, res.transfer)
  await adoptLocal(account.accountId, account.deviceId, { accountKey, keyEpoch: res.keyEpoch })
  await start()
}

/** A signed-in device without the account key opens it with the recovery code. */
export async function unlockWithRecoveryCode(code: string): Promise<void> {
  const account = await api.get<AccountResponse>('')
  if (!account.recoveryKey) throw new Error('no_recovery_code')
  const { accountId, deviceId, keyEpoch, recoveryKey } = account
  const secret = recoverySecret(code)
  const accountKey = await (
    isLegacyCopy(recoveryKey)
      ? openRecovery(code, accountId, recoveryKey)
      : openAccountKey(secret, { name: RECOVERY, epoch: keyEpoch }, recoveryKey)
  ).catch(() => {
    throw new Error('wrong_recovery_code')
  })
  await adoptLocal(accountId, deviceId, { accountKey, keyEpoch })
  await start([{ kind: 'recovery', name: RECOVERY, secret }], account)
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
    await local.put(ACCOUNT_SLOT, {
      ...known,
      accountKey: null,
      deviceSecret: null,
    } satisfies LocalAccount)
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
