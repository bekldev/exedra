import { useEffect, useRef, useState } from 'react'
import { Menu, Mic, MicOff, MonitorUp, PhoneOff, Video, VideoOff } from 'lucide-react'
import type { CallParticipant } from '@exedra/protocol'
import { Avatar } from '../components/Avatar.tsx'
import { type MessageKey, t } from '../i18n/index.ts'
import { activeSession, joinCall, leaveCall, useActiveCall } from '../lib/activeCall.ts'
import { callsSupported } from '../lib/call.ts'
import { isApiError } from '../lib/api.ts'
import { useEngine, useNames } from '../lib/hooks.ts'
import { type ChannelView as ChannelInfo, type SpaceView, useApp } from '../lib/store.ts'

/** Stable empty list: a new [] per render would make the store selector loop forever. */
const NO_PARTICIPANTS: CallParticipant[] = []

function VideoTile({
  stream,
  label,
  muted,
  screen,
}: {
  stream: MediaStream
  label: string
  muted?: boolean
  screen?: boolean
}) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream
  }, [stream])
  return (
    <div className={`tile${screen ? ' screen' : ''}`}>
      <video ref={ref} autoPlay playsInline muted={muted} aria-label={label} />
      <span className="caption">{label}</span>
    </div>
  )
}

function AudioSink({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream
  }, [stream])
  return <audio ref={ref} autoPlay />
}

function joinError(err: unknown): MessageKey {
  if (err instanceof Error && err.message === 'unsupported') return 'call.unsupported'
  if (err instanceof Error && err.message === 'not_ready') return 'call.notReady'
  if (err instanceof Error && err.name === 'NotAllowedError') return 'call.permission'
  if (isApiError(err, 'media_unavailable')) return 'call.unavailable'
  if (isApiError(err, 'budget_exceeded')) return 'call.budget'
  if (isApiError(err, 'limit_reached')) return 'call.full'
  return 'error.generic'
}

function elapsed(since: number, now: number): string {
  const s = Math.max(0, Math.floor((now - since) / 1000))
  const mm = String(Math.floor(s / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export function CallView({
  space,
  channel,
  onMenu,
}: {
  space: SpaceView
  channel: ChannelInfo
  onMenu: () => void
}) {
  const engine = useEngine()
  const names = useNames()
  const myName = useApp((s) => s.account?.displayName ?? '')
  const myMdid = engine.space(space.spaceId)?.mdid ?? ''
  const channelName = channel.name ?? '…'
  const participants = useApp((s) => s.calls[channel.id] ?? NO_PARTICIPANTS)
  const call = useActiveCall()
  const inThisCall = call?.channelId === channel.id
  const [error, setError] = useState<MessageKey | null>(null)
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(Date.now())
  const supported = callsSupported()

  useEffect(() => {
    if (!inThisCall) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [inThisCall])

  useEffect(() => {
    if (call?.error === 'budget_exceeded') setError('call.budget')
  }, [call?.error])

  const join = async () => {
    setBusy(true)
    setError(null)
    try {
      await joinCall(engine, space.spaceId, channel.id)
    } catch (err) {
      setError(joinError(err))
    } finally {
      setBusy(false)
    }
  }

  const act = async (fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (err) {
      setError(
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'call.permission'
          : 'error.generic',
      )
    }
  }

  const session = activeSession()
  const remoteVideo = call?.remote.filter((r) => r.kind !== 'audio') ?? []
  const remoteAudio = call?.remote.filter((r) => r.kind === 'audio') ?? []
  const withVideo = new Set(remoteVideo.filter((r) => r.kind === 'video').map((r) => r.mdid))

  return (
    <div className="call">
      <header className="main-header">
        <div className="row titles">
          <button
            type="button"
            className="icon-btn mobile-only"
            aria-label={t('nav.openMenu')}
            onClick={onMenu}
          >
            <Menu size={20} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <div className="titles">
            <h1 className="headline-md">{channelName}</h1>
            <p className="body-sm muted">
              {space.name ?? '…'} · {t('call.participants', { count: participants.length })}
              {inThisCall && call
                ? ` · ${t('call.encrypted')} · ${elapsed(call.joinedAt, now)}`
                : ''}
            </p>
          </div>
        </div>
        {call?.screen || remoteVideo.some((r) => r.kind === 'screen') ? (
          <span className="badge">{t('call.screenActive')}</span>
        ) : null}
      </header>
      {!supported ? (
        <div className="banner banner-error" role="alert">
          {t('call.unsupported')}
        </div>
      ) : null}
      {error ? (
        <div className="banner banner-error" role="alert">
          {t(error)}
        </div>
      ) : null}
      <div className="call-stage">
        <div className="call-grid" aria-label={t('call.stage')}>
          {inThisCall && call ? (
            <>
              {call.screen ? (
                <VideoTile stream={call.screen} label={t('call.yourScreen')} muted screen />
              ) : null}
              {remoteVideo
                .filter((r) => r.kind === 'screen')
                .map((r) => (
                  <VideoTile
                    key={r.mid}
                    stream={r.stream}
                    label={t('call.sharing', {
                      name: names(participants.find((p) => p.mdid === r.mdid)?.memberId ?? ''),
                    })}
                    screen
                  />
                ))}
              {call.camera ? (
                <VideoTile stream={call.camera} label={t('call.you', { name: myName })} muted />
              ) : (
                <div className="tile">
                  <Avatar name={myName} self />
                  <span className="caption">
                    {call.muted ? (
                      <MicOff size={12} strokeWidth={1.5} aria-label={t('call.muted')} />
                    ) : null}
                    {t('call.you', { name: myName })}
                  </span>
                </div>
              )}
              {participants
                .filter((p) => p.mdid !== myMdid)
                .map((p) => {
                  const video = remoteVideo.find((r) => r.mdid === p.mdid && r.kind === 'video')
                  return video ? (
                    <VideoTile key={p.mdid} stream={video.stream} label={names(p.memberId)} />
                  ) : (
                    <div key={p.mdid} className="tile">
                      <Avatar name={names(p.memberId)} />
                      <span className="caption">
                        {p.muted ? (
                          <MicOff size={12} strokeWidth={1.5} aria-label={t('call.muted')} />
                        ) : null}
                        {names(p.memberId)}
                        {!withVideo.has(p.mdid) && p.camera ? ` · ${t('common.loading')}` : ''}
                      </span>
                    </div>
                  )
                })}
              {remoteAudio.map((r) => (
                <AudioSink key={r.mid} stream={r.stream} />
              ))}
            </>
          ) : (
            <div className="empty">
              <h2 className="title-lg">{channelName}</h2>
              <p className="body-sm muted">
                {participants.length > 0
                  ? t('call.othersIn', {
                      names: participants.map((p) => names(p.memberId)).join(', '),
                    })
                  : t('call.nobody')}
              </p>
              <p className="body-sm muted">{t('call.e2eeNote')}</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={join}
                disabled={!supported || busy}
              >
                {busy ? t('common.loading') : t('call.join')}
              </button>
            </div>
          )}
        </div>
      </div>
      {inThisCall && call && session ? (
        <div className="call-controls" role="toolbar" aria-label={t('call.controls')}>
          <button
            type="button"
            className="btn btn-secondary"
            aria-pressed={call.muted}
            onClick={() => void act(() => session.setMuted(!call.muted))}
          >
            {call.muted ? (
              <MicOff size={16} strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Mic size={16} strokeWidth={1.5} aria-hidden="true" />
            )}
            {call.muted ? t('call.unmute') : t('call.mute')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            aria-pressed={!!call.camera}
            onClick={() => void act(() => session.setCamera(!call.camera))}
          >
            {call.camera ? (
              <VideoOff size={16} strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Video size={16} strokeWidth={1.5} aria-hidden="true" />
            )}
            {call.camera ? t('call.cameraOff') : t('call.cameraOn')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            aria-pressed={!!call.screen}
            onClick={() => void act(() => session.setScreen(!call.screen))}
          >
            <MonitorUp size={16} strokeWidth={1.5} aria-hidden="true" />
            {call.screen ? t('call.stopShare') : t('call.share')}
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void leaveCall()}>
            <PhoneOff size={16} strokeWidth={1.5} aria-hidden="true" />
            {t('call.leave')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
