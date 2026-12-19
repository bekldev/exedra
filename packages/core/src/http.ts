import { ACCOUNT_PREFIX, type ApiErrorBody } from '@exedra/protocol'
import type { ApiError } from './errors.ts'

export const API_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
}

/** Headers for the web app itself. The Cloudflare adapter ships the same values in `_headers`. */
export const APP_SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy':
    'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=(), interest-cohort=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(data === undefined ? null : JSON.stringify(data), {
    status: data === undefined && status === 200 ? 204 : status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...API_SECURITY_HEADERS,
      ...extra,
    },
  })
}

export function errorResponse(err: ApiError): Response {
  const body: ApiErrorBody = { error: err.code }
  return json(body, err.status)
}

/**
 * The session cookie is only sent to account endpoints, never with space requests, so the
 * server cannot link a space request to an account through it.
 */
export const SESSION_COOKIE = '__Secure-exedra_session'

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return null
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=${ACCOUNT_PREFIX}; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=${ACCOUNT_PREFIX}; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
}

/** Truncates an address to its network prefix so the full IP never leaves this function. */
export function networkPrefix(ip: string | null): string {
  if (!ip) return 'unknown'
  if (ip.includes(':')) return ip.split(':').slice(0, 4).join(':')
  return ip.split('.').slice(0, 3).join('.')
}
