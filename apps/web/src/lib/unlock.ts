import type { AccountResponse, KeyringUnlock, RenewKeyRequest } from '@exedra/protocol'
import { accountKeys, openAccountKey, sealAccountKey } from '@exedra/crypto'
import type { Keyring } from './keyring.ts'

/** What this browser needs to act as a device of the account. Encrypted at rest. */
export interface AccountSecrets {
  accountKey: Uint8Array
  keyEpoch: number
  /** Unlocks renewed account keys for this device. Never leaves it. */
  deviceSecret: Uint8Array
}

export const deviceName = (deviceId: string) => `device:${deviceId}`
export const passkeyName = (credentialId: string) => `passkey:${credentialId}`
export const RECOVERY = 'recovery'

/** The current account key from the copy that another device sealed for this one. */
export async function openDeviceCopy(
  account: AccountResponse,
  deviceSecret: Uint8Array,
): Promise<Uint8Array | null> {
  if (!account.deviceKey) return null
  const address = { name: deviceName(account.deviceId), epoch: account.keyEpoch }
  return openAccountKey(deviceSecret, address, account.deviceKey).catch(() => null)
}

/**
 * Whether a way to unlock outlives a renewal. Devices and passkeys have to be known to the
 * account still. A recovery code ends with the device that created it, which may have kept it.
 */
export function survives(item: KeyringUnlock, account: AccountResponse): boolean {
  const device = (id: string) => account.devices.some((d) => d.id === id)
  if (item.name === RECOVERY) return account.recoveryKey !== null && device(item.by)
  return (
    account.devices.some((d) => item.name === deviceName(d.id)) ||
    account.passkeys.some((id) => item.name === passkeyName(id))
  )
}

/** Everything the server stores under the account key, sealed with the next one. */
export async function prepareRenewal(
  keyring: Keyring,
  account: AccountResponse,
  nextKey: Uint8Array,
): Promise<{ request: RenewKeyRequest; lostUnlock: boolean }> {
  const keys = accountKeys(nextKey)
  const { request, unlocks } = await keyring.sealedWith(keys, (item) => survives(item, account))
  const copies = new Map<string, string>()
  for (const item of unlocks) {
    const address = { name: item.name, epoch: account.keyEpoch + 1 }
    copies.set(item.name, await sealAccountKey(item, address, nextKey))
  }
  const labels = []
  for (const { id, label } of account.devices) {
    const text = label ? await keyring.keys.openLabel(label).catch(() => '') : ''
    if (text) labels.push({ id, label: await keys.sealLabel(text) })
  }
  const pick = (ids: string[], name: (id: string) => string) =>
    ids.flatMap((id) => {
      const data = copies.get(name(id))
      return data ? [{ id, data }] : []
    })
  const passkeys = pick(account.passkeys, passkeyName)
  const recovery = copies.get(RECOVERY) ?? null
  return {
    request: {
      epoch: account.keyEpoch,
      ...request,
      labels,
      devices: pick(
        account.devices.map((d) => d.id),
        deviceName,
      ),
      passkeys,
      recovery,
    },
    lostUnlock:
      passkeys.length < account.passkeys.length ||
      (account.recoveryKey !== null && recovery === null),
  }
}
