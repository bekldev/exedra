import type { CallLimits } from '@exedra/protocol'

export interface CoreConfig {
  /** Secret used to sign session and challenge tokens. At least 32 random bytes. */
  sessionSigningKey: string
  rpName: string
  sessionTtlMs: number
  challengeTtlMs: number
  linkTtlMs: number
  /** Lifetime of a member token for space requests. */
  memberTokenTtlMs: number
  ticketTtlMs: number
  /** MLS commits and welcomes are kept this long; messages are kept for good. */
  handshakeRetentionMs: number
  /** Expired invites stay this long so members can still check join proofs made with them. */
  inviteRetentionMs: number
  /** Estimated monthly egress budget for calls, kept below the free 1,000 GB. */
  monthlyMediaBudgetBytes: number
  callLimits: CallLimits
  callHeartbeatMs: number
}

export const DEFAULT_CALL_LIMITS: CallLimits = {
  audioBitrate: 48_000,
  videoBitrate: 500_000,
  videoMaxWidth: 640,
  videoMaxHeight: 360,
  videoMaxFramerate: 24,
  screenBitrate: 1_200_000,
  screenMaxWidth: 1920,
  screenMaxHeight: 1080,
  screenMaxFramerate: 8,
}

export function defaultConfig(sessionSigningKey: string): CoreConfig {
  return {
    sessionSigningKey,
    rpName: 'Exedra',
    sessionTtlMs: 30 * 86_400_000,
    challengeTtlMs: 5 * 60_000,
    linkTtlMs: 5 * 60_000,
    memberTokenTtlMs: 10 * 60_000,
    ticketTtlMs: 5 * 60_000,
    handshakeRetentionMs: 30 * 86_400_000,
    inviteRetentionMs: 30 * 86_400_000,
    monthlyMediaBudgetBytes: 800 * 1_000_000_000,
    callLimits: DEFAULT_CALL_LIMITS,
    callHeartbeatMs: 30_000,
  }
}
