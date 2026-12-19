import {
  type AuthenticationService,
  type CiphersuiteImpl,
  type ClientState,
  type Credential,
  type KeyPackage,
  type MlsContext,
  type PrivateKeyPackage,
  type Proposal,
  clientStateDecoder,
  clientStateEncoder,
  createApplicationMessage,
  createCommit,
  createGroup,
  decode,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  getCiphersuiteImpl,
  joinGroup,
  keyPackageDecoder,
  keyPackageEncoder,
  makeKeyPackageRef,
  mlsExporter,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nobleCryptoProvider,
  defaultCryptoProvider,
  nodeTypes,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
  processKeyPackage,
  processMessage,
  protocolVersions,
  wireformats,
  zeroOutUint8Array,
} from 'ts-mls'
import { ed25519 } from '@noble/curves/ed25519.js'
import {
  type CiphersuiteName,
  bytesEqual,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import { context, derive, mac } from './primitives.ts'

export class MlsProtocolError extends Error {
  override name = 'MlsProtocolError'
}

const implCache = new Map<CiphersuiteName, Promise<CiphersuiteImpl>>()
let providerPromise: Promise<typeof defaultCryptoProvider> | undefined

async function pickProvider() {
  try {
    await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
    return defaultCryptoProvider
  } catch {
    return nobleCryptoProvider
  }
}

export function suiteImpl(suite: CiphersuiteName): Promise<CiphersuiteImpl> {
  let impl = implCache.get(suite)
  if (!impl) {
    providerPromise ??= pickProvider()
    impl = providerPromise.then((provider) => getCiphersuiteImpl(suite, provider))
    implCache.set(suite, impl)
  }
  return impl
}

/** A device inside a space's MLS group, named by its pseudonyms. */
export interface MemberIdentity {
  memberId: string
  mdid: string
}

const IDENTITY_PATTERN = /^([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{8,64})$/

export function encodeIdentity(id: MemberIdentity): Uint8Array {
  return utf8(`${id.memberId}.${id.mdid}`)
}

export function parseCredential(credential: Credential): MemberIdentity {
  if (credential.credentialType !== defaultCredentialTypes.basic || !('identity' in credential)) {
    throw new MlsProtocolError('unsupported credential type')
  }
  const match = IDENTITY_PATTERN.exec(fromUtf8(credential.identity))
  if (!match) throw new MlsProtocolError('malformed credential identity')
  return { memberId: match[1]!, mdid: match[2]! }
}

/**
 * Accepts only basic credentials in the Exedra identity format. Before a client adds a device it
 * checks that the device's signature key carries a certificate from the member key, and the
 * member key itself is confirmed by comparing safety codes out of band.
 */
export const exedraAuthService: AuthenticationService = {
  batchSize: 64,
  async validateCredentialBatch(batches) {
    for (const batch of batches) {
      for (const item of batch) {
        try {
          parseCredential(item.credential)
        } catch {
          return { kind: 'error', error: 'invalid credential' }
        }
      }
    }
    return { kind: 'ok' }
  },
}

async function contextFor(suite: CiphersuiteName): Promise<MlsContext> {
  return { cipherSuite: await suiteImpl(suite), authService: exedraAuthService }
}

export function suiteNameFromId(id: number): CiphersuiteName {
  if (id === 0xf00d) return 'MLS_256_XWING_AES256GCM_SHA512_Ed25519'
  if (id === 1) return 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519'
  throw new MlsProtocolError(`unsupported ciphersuite ${id}`)
}

// ---------- Device keys ----------

export interface DeviceKeys {
  memberId: string
  mdid: string
  signaturePublicKey: Uint8Array
  signaturePrivateKey: Uint8Array
}

/**
 * A device's signature key inside one space. All supported suites use Ed25519, so the key works
 * for every generation of the space's group, and it also signs the device's chat messages.
 */
export async function createDeviceKeys(memberId: string, mdid: string): Promise<DeviceKeys> {
  const impl = await suiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519')
  const pair = await generateSignatureKeyPair(impl)
  return { memberId, mdid, signaturePublicKey: pair.publicKey, signaturePrivateKey: pair.signKey }
}

/**
 * The same device key, derived again from the account seed. A device that signed out and in
 * again keeps its pseudonym and key, so the messages it sent before still verify. Every device
 * of the account can derive it, which grants nothing beyond the member key they already share.
 */
export function deriveDeviceKeys(
  seed: string,
  spaceId: string,
  deviceId: string,
  memberId: string,
  mdid: string,
): DeviceKeys {
  const priv = derive(
    mac(fromBase64Url(seed), context('exedra device key v2', spaceId, deviceId)),
    'exedra device key v2',
  )
  return {
    memberId,
    mdid,
    signaturePublicKey: ed25519.getPublicKey(priv),
    signaturePrivateKey: priv,
  }
}

/** Signs with a device key, whichever format the local WebCrypto produced it in. */
export async function signWithDevice(
  device: Pick<DeviceKeys, 'signaturePrivateKey'>,
  message: Uint8Array,
): Promise<Uint8Array> {
  const impl = await suiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519')
  return impl.signature.sign(device.signaturePrivateKey, message)
}

export interface StoredKeyPackage {
  ref: string
  suite: CiphersuiteName
  lastResort: boolean
  publicPackage: Uint8Array
  privatePackage: Uint8Array
}

export interface GeneratedKeyPackages {
  upload: { ciphersuite: CiphersuiteName; data: string; lastResort: boolean }[]
  stored: StoredKeyPackage[]
}

export async function createKeyPackages(
  device: DeviceKeys,
  suite: CiphersuiteName,
  count: number,
  lastResort: boolean,
): Promise<GeneratedKeyPackages> {
  const impl = await suiteImpl(suite)
  const credential: Credential = {
    credentialType: defaultCredentialTypes.basic,
    identity: encodeIdentity(device),
  }
  const result: GeneratedKeyPackages = { upload: [], stored: [] }
  for (let i = 0; i < count; i++) {
    const kp = await generateKeyPackageWithKey({
      credential,
      cipherSuite: impl,
      signatureKeyPair: {
        publicKey: device.signaturePublicKey,
        signKey: device.signaturePrivateKey,
      },
    })
    const message = encode(mlsMessageEncoder, {
      wireformat: wireformats.mls_key_package,
      version: protocolVersions.mls10,
      keyPackage: kp.publicPackage,
    })
    const ref = toBase64Url(await makeKeyPackageRef(kp.publicPackage, impl.hash))
    result.upload.push({ ciphersuite: suite, data: toBase64Url(message), lastResort })
    result.stored.push({
      ref,
      suite,
      lastResort,
      publicPackage: encode(keyPackageEncoder, kp.publicPackage),
      privatePackage: encode(privateKeyPackageEncoder, kp.privatePackage),
    })
  }
  return result
}

function decodeKeyPackageMessage(bytes: Uint8Array): KeyPackage {
  const msg = decode(mlsMessageDecoder, bytes)
  if (!msg || msg.wireformat !== wireformats.mls_key_package) {
    throw new MlsProtocolError('expected a key package')
  }
  return msg.keyPackage
}

// ---------- Groups ----------

export interface GroupHandle {
  suite: CiphersuiteName
  state: ClientState
}

export function groupIdFor(spaceId: string, generation: number): Uint8Array {
  return utf8(`exedra:v2:${spaceId}:${generation}`)
}

export function encodeGroup(group: GroupHandle): Uint8Array {
  const state = encode(clientStateEncoder, group.state)
  const suite = utf8(group.suite)
  const out = new Uint8Array(1 + suite.length + state.length)
  out[0] = suite.length
  out.set(suite, 1)
  out.set(state, 1 + suite.length)
  return out
}

export function decodeGroup(bytes: Uint8Array): GroupHandle {
  const len = bytes[0]!
  const suite = fromUtf8(bytes.subarray(1, 1 + len)) as CiphersuiteName
  const state = decode(clientStateDecoder, bytes.subarray(1 + len))
  if (!state) throw new MlsProtocolError('corrupt group state')
  return { suite, state }
}

export function groupEpoch(group: GroupHandle): number {
  return Number(group.state.groupContext.epoch)
}

export function isActive(group: GroupHandle): boolean {
  return group.state.groupActiveState.kind === 'active'
}

export interface GroupMember extends MemberIdentity {
  leafIndex: number
  signaturePublicKey: Uint8Array
}

export function groupMembers(group: GroupHandle): GroupMember[] {
  const members: GroupMember[] = []
  group.state.ratchetTree.forEach((node, nodeIndex) => {
    if (!node || node.nodeType !== nodeTypes.leaf) return
    const id = parseCredential(node.leaf.credential)
    members.push({
      ...id,
      leafIndex: nodeIndex / 2,
      signaturePublicKey: node.leaf.signaturePublicKey,
    })
  })
  return members
}

export async function createSpaceGroup(
  device: DeviceKeys,
  spaceId: string,
  generation: number,
  suite: CiphersuiteName,
): Promise<GroupHandle> {
  const context = await contextFor(suite)
  const kp = await createKeyPackages(device, suite, 1, false)
  const stored = kp.stored[0]!
  const state = await createGroup({
    context,
    groupId: groupIdFor(spaceId, generation),
    keyPackage: decode(keyPackageDecoder, stored.publicPackage)!,
    privateKeyPackage: decode(privateKeyPackageDecoder, stored.privatePackage)!,
  })
  return { suite, state }
}

/** Finds the key package a welcome was made for, joins the group and returns the used ref. */
export async function joinFromWelcome(
  welcomeBytes: Uint8Array,
  expectedGroupId: Uint8Array,
  findKeyPackage: (ref: string) => StoredKeyPackage | undefined,
): Promise<{ group: GroupHandle; usedRef: string }> {
  const msg = decode(mlsMessageDecoder, welcomeBytes)
  if (!msg || msg.wireformat !== wireformats.mls_welcome) {
    throw new MlsProtocolError('expected a welcome message')
  }
  const suite = suiteNameFromId(msg.welcome.cipherSuite)
  const context = await contextFor(suite)
  for (const secret of msg.welcome.secrets) {
    const ref = toBase64Url(secret.newMember)
    const stored = findKeyPackage(ref)
    if (!stored) continue
    const state = await joinGroup({
      context,
      welcome: msg.welcome,
      keyPackage: decode(keyPackageDecoder, stored.publicPackage)!,
      privateKeys: decode(privateKeyPackageDecoder, stored.privatePackage) as PrivateKeyPackage,
    })
    if (toBase64Url(state.groupContext.groupId) !== toBase64Url(expectedGroupId)) {
      throw new MlsProtocolError('welcome is for a different group')
    }
    return { group: { suite, state }, usedRef: ref }
  }
  throw new MlsProtocolError('no matching key package for this welcome')
}

export interface AddRequest extends MemberIdentity {
  keyPackage: string | Uint8Array
  /** The device key the server registered and the member key certified. */
  signatureKey: Uint8Array
}

export interface CommitOutput {
  commit: Uint8Array
  welcome: Uint8Array | undefined
  accepted: GroupHandle
  rejected: GroupHandle
  added: MemberIdentity[]
  removed: MemberIdentity[]
}

/**
 * Builds one commit that adds and removes devices. Key packages whose credential or signature
 * key does not match the expected device, or that use another ciphersuite, are rejected.
 */
export async function commitMembershipChanges(
  group: GroupHandle,
  adds: AddRequest[],
  removeMdids: string[],
  decodeB64: (s: string) => Uint8Array,
): Promise<CommitOutput> {
  const context = await contextFor(group.suite)
  const proposals: Proposal[] = []
  const added: MemberIdentity[] = []
  const removed: MemberIdentity[] = []
  const current = groupMembers(group)
  const currentDevices = new Set(current.map((m) => m.mdid))

  for (const add of adds) {
    if (currentDevices.has(add.mdid)) continue
    const bytes = typeof add.keyPackage === 'string' ? decodeB64(add.keyPackage) : add.keyPackage
    const keyPackage = decodeKeyPackageMessage(bytes)
    if (keyPackage.cipherSuite !== context.cipherSuite.id) {
      throw new MlsProtocolError('key package uses a different ciphersuite')
    }
    const identity = parseCredential(keyPackage.leafNode.credential)
    if (identity.memberId !== add.memberId || identity.mdid !== add.mdid) {
      throw new MlsProtocolError('key package identity does not match')
    }
    if (!bytesEqual(keyPackage.leafNode.signaturePublicKey, add.signatureKey)) {
      throw new MlsProtocolError('key package signature key does not match')
    }
    proposals.push(await processKeyPackage({ context, state: group.state, keyPackage }))
    added.push(identity)
  }

  const removeSet = new Set(removeMdids)
  for (const member of current) {
    if (!removeSet.has(member.mdid)) continue
    proposals.push({
      proposalType: defaultProposalTypes.remove,
      remove: { removed: member.leafIndex },
    })
    removed.push({ memberId: member.memberId, mdid: member.mdid })
  }

  const result = await createCommit({
    context,
    state: group.state,
    extraProposals: proposals,
    ratchetTreeExtension: true,
  })
  result.consumed.forEach(zeroOutUint8Array)
  return {
    commit: encode(mlsMessageEncoder, result.commit),
    welcome: result.welcome ? encode(mlsMessageEncoder, result.welcome) : undefined,
    accepted: { suite: group.suite, state: result.newState },
    rejected: { suite: group.suite, state: result.newStateOnReject },
    added,
    removed,
  }
}

/** An empty commit that refreshes the committer's path secrets and starts a new epoch. */
export async function commitKeyRotation(group: GroupHandle): Promise<CommitOutput> {
  return commitMembershipChanges(group, [], [], () => new Uint8Array())
}

export async function encryptApplication(
  group: GroupHandle,
  plaintext: Uint8Array,
): Promise<{ data: Uint8Array; group: GroupHandle }> {
  const context = await contextFor(group.suite)
  const result = await createApplicationMessage({ context, state: group.state, message: plaintext })
  result.consumed.forEach(zeroOutUint8Array)
  return {
    data: encode(mlsMessageEncoder, result.message),
    group: { suite: group.suite, state: result.newState },
  }
}

export type IncomingResult =
  | { kind: 'application'; plaintext: Uint8Array; sender: MemberIdentity; group: GroupHandle }
  | { kind: 'commit'; group: GroupHandle; removedSelf: boolean; committer: MemberIdentity | null }

export async function processIncoming(
  group: GroupHandle,
  bytes: Uint8Array,
): Promise<IncomingResult> {
  const context = await contextFor(group.suite)
  const msg = decode(mlsMessageDecoder, bytes)
  if (
    !msg ||
    (msg.wireformat !== wireformats.mls_private_message &&
      msg.wireformat !== wireformats.mls_public_message)
  ) {
    throw new MlsProtocolError('expected a framed MLS message')
  }
  const before = groupMembers(group)
  const senderOf = (leaf: number | undefined): MemberIdentity | null => {
    if (leaf === undefined) return null
    const m = before.find((x) => x.leafIndex === leaf)
    return m ? { memberId: m.memberId, mdid: m.mdid } : null
  }
  const result = await processMessage({ context, state: group.state, message: msg })
  result.consumed.forEach(zeroOutUint8Array)
  const next: GroupHandle = { suite: group.suite, state: result.newState }
  if (result.kind === 'applicationMessage') {
    const sender = senderOf(result.senderLeafIndex)
    if (!sender) throw new MlsProtocolError('unknown sender')
    return { kind: 'application', plaintext: result.message, sender, group: next }
  }
  return {
    kind: 'commit',
    group: next,
    removedSelf: next.state.groupActiveState.kind === 'removedFromGroup',
    committer: senderOf(result.senderLeafIndex),
  }
}

/** Per-sender media key for a call, derived with the MLS exporter of the current epoch. */
export async function exportCallKey(
  group: GroupHandle,
  channelId: string,
  senderMdid: string,
): Promise<Uint8Array> {
  const impl = await suiteImpl(group.suite)
  return mlsExporter(
    group.state.keySchedule.exporterSecret,
    'exedra call v2',
    utf8(`${channelId}:${senderMdid}`),
    32,
    impl,
  )
}
