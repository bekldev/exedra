import type { MediaProvider } from '@exedra/core'

interface SessionDescription {
  type: 'offer' | 'answer'
  sdp: string
}

interface TracksResponse {
  sessionDescription?: SessionDescription
  requiresImmediateRenegotiation?: boolean
  tracks?: { mid: string; trackName: string; sessionId: string; errorCode?: string }[]
  errorCode?: string
}

/** Cloudflare Realtime SFU over its HTTP API. The app token never leaves the server. */
export function createRealtimeMedia(
  appId: string | undefined,
  appToken: string | undefined,
): MediaProvider {
  const available = !!appId && !!appToken
  const base = `https://rtc.live.cloudflare.com/v1/apps/${appId ?? ''}`

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!available) throw new Error('exedra:media_unavailable')
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!res.ok) throw new Error('exedra:media_unavailable')
    const data = (await res.json()) as T & { errorCode?: string }
    if (data.errorCode) throw new Error('exedra:media_unavailable')
    return data
  }

  return {
    available,
    iceServers: () => [{ urls: ['stun:stun.cloudflare.com:3478'] }],

    async createSession() {
      const data = await call<{ sessionId: string }>('POST', '/sessions/new')
      return { sessionId: data.sessionId }
    },

    async pushTracks(sessionId, sdpOffer, tracks) {
      const data = await call<TracksResponse>('POST', `/sessions/${sessionId}/tracks/new`, {
        sessionDescription: { type: 'offer', sdp: sdpOffer },
        tracks: tracks.map((t) => ({ location: 'local', mid: t.mid, trackName: t.trackName })),
      })
      if (!data.sessionDescription) throw new Error('exedra:media_unavailable')
      return { sdpAnswer: data.sessionDescription.sdp }
    },

    async pullTracks(sessionId, tracks) {
      const data = await call<TracksResponse>('POST', `/sessions/${sessionId}/tracks/new`, {
        tracks: tracks.map((t) => ({
          location: 'remote',
          sessionId: t.sessionId,
          trackName: t.trackName,
        })),
      })
      return {
        sdpOffer: data.sessionDescription?.sdp ?? null,
        requiresImmediateRenegotiation: !!data.requiresImmediateRenegotiation,
        tracks: (data.tracks ?? []).map((t) => ({
          mid: t.mid,
          trackName: t.trackName,
          sessionId: t.sessionId,
          ...(t.errorCode ? { error: t.errorCode } : {}),
        })),
      }
    },

    async renegotiate(sessionId, sdpAnswer) {
      await call('PUT', `/sessions/${sessionId}/renegotiate`, {
        sessionDescription: { type: 'answer', sdp: sdpAnswer },
      })
    },

    async closeTracks(sessionId, mids, sdpOffer) {
      const data = await call<TracksResponse>('PUT', `/sessions/${sessionId}/tracks/close`, {
        tracks: mids.map((mid) => ({ mid })),
        ...(sdpOffer ? { sessionDescription: { type: 'offer', sdp: sdpOffer } } : {}),
        force: !sdpOffer,
      })
      return { sdpAnswer: data.sessionDescription?.sdp ?? null }
    },
  }
}
