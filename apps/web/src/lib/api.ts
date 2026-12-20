import { ACCOUNT_PREFIX, API_PREFIX } from '@exedra/protocol'

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
    this.name = 'ApiError'
  }
}

interface RequestOptions {
  /** Member token for space routes. Space requests never carry the account cookie. */
  token?: string
  /** The answer is a file chunk instead of JSON. */
  binary?: boolean
}

/** Several devices of one person share a limit and may all react to the same event. */
const RATE_LIMIT_RETRIES = 4

async function request<T>(
  method: string,
  url: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {}
  const bytes = body instanceof Uint8Array
  if (body !== undefined) {
    headers['Content-Type'] = bytes ? 'application/octet-stream' : 'application/json'
  }
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  let res: Response
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, {
        method,
        credentials: options.token === undefined ? 'same-origin' : 'omit',
        headers,
        body: bytes
          ? (body as Uint8Array<ArrayBuffer>)
          : body === undefined
            ? undefined
            : JSON.stringify(body),
      })
    } catch {
      throw new ApiError(0, 'network')
    }
    // The server refuses before it does anything, so trying again is safe for every request.
    if (res.status !== 429 || attempt >= RATE_LIMIT_RETRIES) break
    await new Promise((r) => setTimeout(r, 2 ** attempt * 500 * (1 + Math.random())))
  }
  if (options.binary && res.ok) {
    try {
      return new Uint8Array(await res.arrayBuffer()) as T
    } catch {
      throw new ApiError(0, 'network')
    }
  }
  const text = await res.text()
  let data: unknown
  try {
    data = text ? JSON.parse(text) : undefined
  } catch {
    data = undefined
  }
  if (!res.ok) {
    const code = (data as { error?: string } | undefined)?.error ?? 'internal'
    if (res.status === 401 && options.token === undefined) unauthorizedHandler?.()
    throw new ApiError(res.status, code)
  }
  return data as T
}

let unauthorizedHandler: (() => void) | null = null

/** Called when the account session ends, for example after the device was removed elsewhere. */
export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler
}

/** Account routes. The session cookie is scoped to these paths. */
export const api = {
  get: <T>(path: string) => request<T>('GET', ACCOUNT_PREFIX + path, undefined),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', ACCOUNT_PREFIX + path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', ACCOUNT_PREFIX + path, body),
  del: <T>(path: string) => request<T>('DELETE', ACCOUNT_PREFIX + path, undefined),
}

/** Space routes without a member token: creating, joining and signing in to a space. */
export function spaceRequest<T>(method: string, spaceId: string, path: string, body?: unknown) {
  return request<T>(method, `${API_PREFIX}/s/${spaceId}${path}`, body, { token: '' })
}

/** Space routes as a member. */
export function memberRequest<T>(
  token: string,
  method: string,
  spaceId: string,
  path: string,
  body?: unknown,
  binary = false,
) {
  return request<T>(method, `${API_PREFIX}/s/${spaceId}${path}`, body, { token, binary })
}

export function isApiError(err: unknown, code?: string): err is ApiError {
  return err instanceof ApiError && (code === undefined || err.code === code)
}
