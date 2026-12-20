import { ErrorCode } from '@exedra/protocol'

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  stale_epoch: 409,
  sync_required: 409,
  rate_limited: 429,
  limit_reached: 409,
  budget_exceeded: 503,
  media_unavailable: 503,
  storage_full: 507,
  expired: 410,
  internal: 500,
}

/**
 * Errors keep only their message across Durable Object RPC, so the code travels in the message.
 */
export class ApiError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode) {
    super(`exedra:${code}`)
    this.code = code
  }
  get status(): number {
    return STATUS[this.code]
  }
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err
  const message = err instanceof Error ? err.message : ''
  const match = /exedra:([a-z_]+)/.exec(message)
  if (match && match[1]! in STATUS) return new ApiError(match[1] as ErrorCode)
  return new ApiError(ErrorCode.internal)
}

export function fail(code: ErrorCode): never {
  throw new ApiError(code)
}
