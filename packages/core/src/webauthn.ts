import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { fromBase64Url } from '@exedra/protocol'
import { ApiError } from './errors.ts'
import type { PasskeyVerifier, WebAuthnJsonObject } from './ports.ts'

/** Passkey checks backed by SimpleWebAuthn. Works in Workers and in Node.js. */
export function createWebAuthnVerifier(): PasskeyVerifier {
  return {
    async registrationOptions(input) {
      const options = await generateRegistrationOptions({
        rpName: input.rpName,
        rpID: input.rpId,
        userName: input.userName,
        userDisplayName: input.userName,
        userID: fromBase64Url(input.userId) as Uint8Array<ArrayBuffer>,
        challenge: fromBase64Url(input.challenge) as Uint8Array<ArrayBuffer>,
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
        supportedAlgorithmIDs: [-8, -7, -257],
      })
      return options as unknown as WebAuthnJsonObject
    },

    async verifyRegistration(input) {
      const result = await verifyRegistrationResponse({
        response: input.response as unknown as RegistrationResponseJSON,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRpId,
        requireUserVerification: false,
      }).catch(() => ({ verified: false as const }))
      if (!result.verified) throw new ApiError('unauthorized')
      const c = result.registrationInfo.credential
      return {
        id: c.id,
        publicKey: c.publicKey,
        counter: c.counter,
        transports: c.transports ?? [],
      }
    },

    async authenticationOptions(input) {
      const options = await generateAuthenticationOptions({
        rpID: input.rpId,
        challenge: fromBase64Url(input.challenge) as Uint8Array<ArrayBuffer>,
        userVerification: 'preferred',
      })
      return options as unknown as WebAuthnJsonObject
    },

    async verifyAuthentication(input) {
      const result = await verifyAuthenticationResponse({
        response: input.response as unknown as AuthenticationResponseJSON,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRpId,
        requireUserVerification: false,
        credential: {
          id: input.credential.id,
          publicKey: input.credential.publicKey as Uint8Array<ArrayBuffer>,
          counter: input.credential.counter,
          transports: input.credential.transports as AuthenticatorTransport[],
        },
      }).catch(() => ({ verified: false, authenticationInfo: { newCounter: 0 } }))
      if (!result.verified) throw new ApiError('unauthorized')
      return { newCounter: result.authenticationInfo.newCounter }
    },
  }
}
