import type { CallLimits } from '@exedra/protocol'

export interface CoreConfig {
  /** Secret used to sign session and challenge tokens. At least 32 random bytes. */
  sessionSigningKey: string
  rpName: string
  sessionTtlMs: number
  challengeTtlMs: number
  linkTtlMs: number
  /** Ciphertexts older than this are deleted even if some device never fetched them. */
  messageRetentionMs: number
  welcomeRetentionMs: number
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
    messageRetentionMs: 30 * 86_400_000,
    welcomeRetentionMs: 30 * 86_400_000,
    monthlyMediaBudgetBytes: 800 * 1_000_000_000,
    callLimits: DEFAULT_CALL_LIMITS,
    callHeartbeatMs: 30_000,
  }
}
