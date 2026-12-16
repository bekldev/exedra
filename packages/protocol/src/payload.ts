import { z } from 'zod'
import { Seq } from './schemas.ts'

export const MAX_TEXT_LENGTH = 4000

/**
 * The plaintext inside an MLS application message. The server never sees it.
 */
export const AppPayload = z.discriminatedUnion('t', [
  z.object({ v: z.literal(1), t: z.literal('text'), body: z.string().min(1).max(MAX_TEXT_LENGTH) }),
  z.object({
    v: z.literal(1),
    t: z.literal('edit'),
    target: Seq,
    body: z.string().min(1).max(MAX_TEXT_LENGTH),
  }),
  z.object({ v: z.literal(1), t: z.literal('delete'), target: Seq }),
])
export type AppPayload = z.infer<typeof AppPayload>

export function encodePayload(payload: AppPayload): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(AppPayload.parse(payload)))
}

export function decodePayload(bytes: Uint8Array): AppPayload {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  return AppPayload.parse(JSON.parse(text))
}

export const ErrorCode = {
  badRequest: 'bad_request',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not_found',
  conflict: 'conflict',
  staleEpoch: 'stale_epoch',
  syncRequired: 'sync_required',
  rateLimited: 'rate_limited',
  limitReached: 'limit_reached',
  budgetExceeded: 'budget_exceeded',
  mediaUnavailable: 'media_unavailable',
  expired: 'expired',
  internal: 'internal',
} as const
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode]
