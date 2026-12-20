import {
  type PushPayload,
  fromBase64Url,
  fromUtf8,
  randomId,
  toBase64Url,
  utf8,
} from '@exedra/protocol'
import type { MediaProvider, PasskeyVerifier, PushAddress, PushSender } from '../src/index.ts'

/**
 * Test-only passkey verifier. It checks the challenge round-trip but no signatures, so it must
 * never be part of a deployed build. Real passkeys are covered by the Playwright tests.
 */
export function createFakeVerifier(): PasskeyVerifier {
  const challengeOf = (response: Record<string, unknown>): string => {
    const inner = response.response as { clientDataJSON: string }
    return (JSON.parse(fromUtf8(fromBase64Url(inner.clientDataJSON))) as { challenge: string })
      .challenge
  }
  return {
    async registrationOptions(input) {
      return {
        challenge: input.challenge,
        user: { id: input.userId, name: input.userName },
        rp: { id: input.rpId },
      }
    },
    async verifyRegistration(input) {
      if (challengeOf(input.response) !== input.expectedChallenge)
        throw new Error('exedra:unauthorized')
      const id = String(input.response.id)
      return { id, publicKey: utf8(id), counter: 0, transports: ['internal'] }
    },
    async authenticationOptions(input) {
      return { challenge: input.challenge, rpId: input.rpId }
    },
    async verifyAuthentication(input) {
      if (challengeOf(input.response) !== input.expectedChallenge)
        throw new Error('exedra:unauthorized')
      const inner = input.response.response as { signature: string }
      if (inner.signature !== `sig:${input.credential.id}`) throw new Error('exedra:unauthorized')
      return { newCounter: input.credential.counter + 1 }
    },
  }
}

export function fakeRegistrationResponse(challenge: string, credentialId = randomId()) {
  return {
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    response: { clientDataJSON: toBase64Url(utf8(JSON.stringify({ challenge }))) },
  }
}

export function fakeAuthenticationResponse(
  challenge: string,
  credentialId: string,
  userId: string,
) {
  return {
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: toBase64Url(utf8(JSON.stringify({ challenge }))),
      signature: `sig:${credentialId}`,
      userHandle: userId,
    },
  }
}

/** Every push the fake sender got, by endpoint. The actors run in the same process as the tests. */
const pushes = new Map<string, { address: PushAddress; payload: PushPayload }[]>()

export function pushesTo(endpoint: string) {
  return pushes.get(endpoint) ?? []
}

/** Records pushes instead of sending them. Endpoints that contain `gone` count as expired. */
/** Shorter waiting times, so that tests see a new push address both settle and expire. */
export const TEST_CONFIG = {
  pushSettleMs: 2000,
  pushRetryMs: 300,
  fileStorageBytes: 600_000_000,
}

/** Addresses with 'gone' never work, those with 'fresh' only from the third attempt on. */
export function createFakePush(): PushSender {
  return {
    async send(address, payload) {
      pushes.set(address.endpoint, [...pushesTo(address.endpoint), { address, payload }])
      const early = address.endpoint.includes('fresh') && pushesTo(address.endpoint).length < 3
      return early || address.endpoint.includes('gone') ? 'gone' : 'sent'
    },
  }
}

/** Media relay stand-in that records calls and returns placeholder SDP. */
export function createFakeMedia(): MediaProvider {
  let n = 0
  return {
    available: true,
    iceServers: () => [{ urls: ['stun:stun.example.test:3478'] }],
    async createSession() {
      return { sessionId: `session-${++n}` }
    },
    async pushTracks(_sessionId, _sdp, _tracks) {
      return { sdpAnswer: 'v=0 answer' }
    },
    async pullTracks(_sessionId, tracks) {
      return {
        sdpOffer: 'v=0 offer',
        requiresImmediateRenegotiation: true,
        tracks: tracks.map((t, i) => ({
          mid: String(i + 10),
          trackName: t.trackName,
          sessionId: t.sessionId,
        })),
      }
    },
    async renegotiate() {},
    async closeTracks() {
      return { sdpAnswer: 'v=0 answer' }
    },
  }
}
