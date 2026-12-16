import { type FormEvent, useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { CIPHERSUITES, INVITE_TTLS, type InviteCreated } from '@exedra/protocol'
import { type SafetyCode, buildLinkUrl, createLinkSecret, linkControlCode } from '@exedra/crypto'
import { Avatar } from '../components/Avatar.tsx'
import { Dialog } from '../components/Dialog.tsx'
import { QrCode } from '../components/QrCode.tsx'
import { type MessageKey, formatDate, formatDateTime, t } from '../i18n/index.ts'
import { api, isApiError } from '../lib/api.ts'
import { errorKey, useEngine } from '../lib/hooks.ts'
import { createLinkWithSecret } from '../lib/session.ts'
import { navigate, useApp } from '../lib/store.ts'

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="btn btn-secondary"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 2000)
        })
      }}
    >
      {done ? (
        <Check size={16} strokeWidth={1.5} aria-hidden="true" />
      ) : (
        <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
      )}
      {done ? t('common.copied') : t('common.copy')}
    </button>
  )
}

export function CreateServerDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const { guildId } = await api.post<{ guildId: string }>('/guilds', {
        name: name.trim(),
        firstChannelName: t('server.defaultChannel'),
      })
      await engine.refreshAll()
      const snap = await engine.refreshGuild(guildId)
      onClose()
      navigate({ name: 'guild', guildId, channelId: snap?.channels[0]?.id ?? null })
    } catch (err) {
      setError(isApiError(err, 'limit_reached') ? 'server.limit' : errorKey(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title={t('server.createTitle')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label htmlFor="server-name">{t('server.name')}</label>
          <input
            id="server-name"
            data-autofocus="true"
            className="input"
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
          />
          <span className="hint">{t('server.nameHint')}</span>
        </div>
        {error ? (
          <p className="error-text" role="alert">
            {t(error)}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>
            {t('server.create')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

export function JoinServerDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('')
  const [error, setError] = useState(false)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const match = /#\/invite\/([A-Za-z0-9_-]{8,64})\/([A-Za-z0-9_-]{8,64})/.exec(text.trim())
    if (!match) {
      setError(true)
      return
    }
    onClose()
    navigate({ name: 'invite', guildId: match[1]!, code: match[2]! })
  }
  return (
    <Dialog title={t('server.joinTitle')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label htmlFor="invite-link">{t('server.inviteLink')}</label>
          <input
            id="invite-link"
            data-autofocus="true"
            className="input mono"
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
          />
        </div>
        {error ? (
          <p className="error-text" role="alert">
            {t('invite.invalid')}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!text.trim()}>
            {t('server.join')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

export function ChannelDialog({
  guildId,
  channel,
  onClose,
}: {
  guildId: string
  channel?: { id: string; name: string; kind: 'text' | 'voice' }
  onClose: () => void
}) {
  const engine = useEngine()
  const [name, setName] = useState(channel?.name ?? '')
  const [kind, setKind] = useState<'text' | 'voice'>(channel?.kind ?? 'text')
  const [error, setError] = useState<MessageKey | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      if (channel) {
        await api.patch(`/guilds/${guildId}/channels/${channel.id}`, { name: name.trim() })
        await engine.refreshGuild(guildId)
      } else {
        const { channelId } = await api.post<{ channelId: string }>(`/guilds/${guildId}/channels`, {
          name: name.trim(),
          kind,
        })
        await engine.refreshGuild(guildId)
        navigate({ name: 'guild', guildId, channelId })
      }
      onClose()
    } catch (err) {
      setError(isApiError(err, 'limit_reached') ? 'channel.limit' : errorKey(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title={channel ? t('channel.renameTitle') : t('channel.createTitle')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {!channel ? (
          <div className="segmented" role="group" aria-label={t('channel.kind')}>
            <button type="button" aria-pressed={kind === 'text'} onClick={() => setKind('text')}>
              {t('channel.kindText')}
            </button>
            <button type="button" aria-pressed={kind === 'voice'} onClick={() => setKind('voice')}>
              {t('channel.kindVoice')}
            </button>
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="channel-name">{t('channel.name')}</label>
          <input
            id="channel-name"
            data-autofocus="true"
            className="input"
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {error ? (
          <p className="error-text" role="alert">
            {t(error)}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>
            {channel ? t('common.save') : t('channel.create')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

export function InviteDialog({ guildId, onClose }: { guildId: string; onClose: () => void }) {
  const guild = useApp((s) => s.guilds[guildId])
  const [ttl, setTtl] = useState<number>(86400)
  const [invite, setInvite] = useState<InviteCreated | null>(null)
  const [error, setError] = useState<MessageKey | null>(null)
  useEffect(() => {
    let cancelled = false
    setInvite(null)
    api
      .post<InviteCreated>(`/guilds/${guildId}/invites`, { ttlSeconds: ttl })
      .then((inv) => !cancelled && setInvite(inv))
      .catch((err: unknown) => !cancelled && setError(errorKey(err)))
    return () => {
      cancelled = true
    }
  }, [guildId, ttl])
  const link = invite ? `${location.origin}/#/invite/${guildId}/${invite.code}` : ''
  const ttlLabel: Record<number, MessageKey> = {
    3600: 'invite.ttl1h',
    86400: 'invite.ttl24h',
    604800: 'invite.ttl7d',
  }
  return (
    <Dialog
      title={t('invite.title')}
      subtitle={guild?.name}
      onClose={onClose}
      actions={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {t('common.done')}
        </button>
      }
    >
      <p className="body-lg">{t('invite.intro')}</p>
      <div className="field">
        <span className="label-md muted">{t('invite.validity')}</span>
        <div className="segmented" role="group" aria-label={t('invite.validity')}>
          {INVITE_TTLS.map((v) => (
            <button key={v} type="button" aria-pressed={ttl === v} onClick={() => setTtl(v)}>
              {t(ttlLabel[v]!)}
            </button>
          ))}
        </div>
      </div>
      {invite ? (
        <div className="stack">
          <div className="row">
            <input
              className="input mono"
              readOnly
              value={link}
              aria-label={t('server.inviteLink')}
              onFocus={(e) => e.target.select()}
            />
            <CopyButton text={link} />
          </div>
          <p className="body-sm muted">
            {t('invite.expires', { date: formatDateTime(invite.expiresAt) })}
          </p>
        </div>
      ) : error ? (
        <p className="error-text" role="alert">
          {t(error)}
        </p>
      ) : (
        <p className="body-sm muted">{t('common.loading')}</p>
      )}
    </Dialog>
  )
}

export function SafetyCodeDialog({
  peerId,
  peerName,
  channelId,
  onClose,
}: {
  peerId: string
  peerName: string
  channelId?: string
  onClose: () => void
}) {
  const engine = useEngine()
  const verified = useApp((s) => s.verified[peerId])
  const [code, setCode] = useState<SafetyCode | null | undefined>(undefined)
  useEffect(() => {
    void engine.safetyCode(peerId, channelId).then(setCode)
  }, [engine, peerId, channelId])
  const isVerified = !!code && verified?.fingerprint === code.fingerprint
  return (
    <Dialog
      title={peerName}
      subtitle={t('safety.title')}
      aside={<Avatar name={peerName} />}
      onClose={onClose}
      actions={
        code ? (
          <>
            <CopyButton text={code.groups.join(' ')} />
            {isVerified ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void engine.markVerified(peerId, null)}
              >
                {t('safety.unverify')}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void engine.markVerified(peerId, code.fingerprint)}
              >
                {t('safety.markVerified')}
              </button>
            )}
          </>
        ) : null
      }
    >
      <p className="body-lg">{t('safety.intro')}</p>
      {code === undefined ? (
        <p className="body-sm muted">{t('common.loading')}</p>
      ) : code === null ? (
        <p className="body-sm muted">{t('safety.unavailable')}</p>
      ) : (
        <>
          <div className="safety-grid" aria-label={t('safety.title')}>
            {code.groups.map((g, i) => (
              <span key={i}>{g}</span>
            ))}
          </div>
          {isVerified ? (
            <p className="row">
              <span className="badge badge-verified">
                <Check size={14} strokeWidth={1.5} aria-hidden="true" />
                {t('safety.verified')}
              </span>
              <span className="body-sm muted">
                {t('safety.verifiedOn', { date: formatDate(verified!.at) })}
              </span>
            </p>
          ) : verified ? (
            <p className="body-sm error-text">{t('safety.changed')}</p>
          ) : null}
          <p className="body-sm muted">{t('safety.devicesNote')}</p>
        </>
      )}
    </Dialog>
  )
}

export function LinkQrDialog({ onClose }: { onClose: () => void }) {
  const me = useApp((s) => s.me)
  const [state, setState] = useState<{ url: string; code: string; expiresAt: number } | null>(null)
  const [now, setNow] = useState(Date.now())
  const [error, setError] = useState<MessageKey | null>(null)
  const [round, setRound] = useState(0)

  useEffect(() => {
    let cancelled = false
    const secret = createLinkSecret()
    setState(null)
    void (async () => {
      try {
        const { linkId, expiresAt } = await createLinkWithSecret(secret)
        const url = buildLinkUrl(location.origin, { userId: me!.userId, linkId, secret })
        const code = await linkControlCode(secret)
        if (!cancelled) setState({ url, code, expiresAt })
      } catch (err) {
        if (!cancelled) setError(errorKey(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [me, round])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const remaining = state ? Math.max(0, Math.floor((state.expiresAt - now) / 1000)) : 0
  const mm = String(Math.floor(remaining / 60)).padStart(2, '0')
  const ss = String(remaining % 60).padStart(2, '0')

  return (
    <Dialog
      title={t('link.qrTitle')}
      subtitle={t('link.qrIntro')}
      onClose={onClose}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={() => setRound((r) => r + 1)}>
            {t('link.newCode')}
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {t('common.close')}
          </button>
        </>
      }
    >
      <ol className="steps">
        <li>
          <span className="num">1</span>
          <span>{t('link.step1')}</span>
        </li>
        <li>
          <span className="num">2</span>
          <span>{t('link.step2')}</span>
        </li>
        <li>
          <span className="num">3</span>
          <span>{t('link.step3')}</span>
        </li>
      </ol>
      {state ? (
        remaining > 0 ? (
          <div className="stack">
            <QrCode value={state.url} label={t('link.qrLabel')} />
            <div className="code-display" aria-label={t('link.controlCode')}>
              {state.code}
            </div>
            <p className="body-sm muted">{t('link.validFor', { time: `${mm}:${ss}` })}</p>
            <details>
              <summary className="body-sm">{t('link.showLink')}</summary>
              <div className="row">
                <input
                  className="input mono"
                  readOnly
                  value={state.url}
                  aria-label={t('link.pasteLabel')}
                />
                <CopyButton text={state.url} />
              </div>
            </details>
          </div>
        ) : (
          <p className="body-sm muted">{t('link.expired')}</p>
        )
      ) : error ? (
        <p className="error-text" role="alert">
          {t(error)}
        </p>
      ) : (
        <p className="body-sm muted">{t('common.loading')}</p>
      )}
    </Dialog>
  )
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
}: {
  title: string
  body: string
  confirmLabel: string
  danger?: boolean
  onConfirm: () => Promise<void> | void
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={danger ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await onConfirm()
                onClose()
              } catch (err) {
                setError(errorKey(err))
              } finally {
                setBusy(false)
              }
            }}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="body-lg">{body}</p>
      {error ? (
        <p className="error-text" role="alert">
          {t(error)}
        </p>
      ) : null}
    </Dialog>
  )
}

export function ServerDialog({ guildId, onClose }: { guildId: string; onClose: () => void }) {
  const engine = useEngine()
  const guild = useApp((s) => s.guilds[guildId])
  const [name, setName] = useState(guild?.name ?? '')
  const [suite, setSuite] = useState<string>(CIPHERSUITES[0])
  const [confirm, setConfirm] = useState<'leave' | 'delete' | 'suite' | null>(null)
  const [error, setError] = useState<MessageKey | null>(null)
  const [done, setDone] = useState(false)
  if (!guild) return null
  const canManage = guild.myRole === 'owner' || guild.myRole === 'admin'

  const rename = async (e: FormEvent) => {
    e.preventDefault()
    try {
      await api.patch(`/guilds/${guildId}`, { name: name.trim() })
      await engine.refreshAll()
      setDone(true)
    } catch (err) {
      setError(errorKey(err))
    }
  }

  return (
    <>
      <Dialog title={t('server.settingsTitle')} subtitle={guild.name} onClose={onClose}>
        {canManage ? (
          <form className="stack" onSubmit={rename}>
            <div className="field">
              <label htmlFor="server-rename">{t('server.name')}</label>
              <input
                id="server-rename"
                className="input"
                value={name}
                maxLength={64}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="row">
              <button
                type="submit"
                className="btn btn-secondary"
                disabled={!name.trim() || name.trim() === guild.name}
              >
                {t('common.save')}
              </button>
              {done ? <span className="body-sm muted">{t('common.saved')}</span> : null}
            </div>
          </form>
        ) : null}
        {canManage ? (
          <div className="stack">
            <div className="field">
              <label htmlFor="server-suite">{t('server.suite')}</label>
              <span className="hint">{t('server.suiteHint')}</span>
              <select
                id="server-suite"
                className="select mono"
                value={suite}
                onChange={(e) => setSuite(e.target.value)}
              >
                {CIPHERSUITES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setConfirm('suite')}
              >
                {t('server.suiteApply')}
              </button>
            </div>
          </div>
        ) : null}
        {error ? (
          <p className="error-text" role="alert">
            {t(error)}
          </p>
        ) : null}
        <div className="danger-zone">
          <p className="body-sm">
            {guild.myRole === 'owner' ? t('server.leaveOwnerHint') : t('server.leaveHint')}
          </p>
          <div className="row">
            <button type="button" className="btn btn-danger" onClick={() => setConfirm('leave')}>
              {t('server.leave')}
            </button>
            {guild.myRole === 'owner' ? (
              <button type="button" className="btn btn-danger" onClick={() => setConfirm('delete')}>
                {t('server.delete')}
              </button>
            ) : null}
          </div>
        </div>
      </Dialog>
      {confirm === 'leave' ? (
        <ConfirmDialog
          title={t('server.leaveTitle', { name: guild.name })}
          body={t('server.leaveBody')}
          confirmLabel={t('server.leave')}
          danger
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            await api.post(`/guilds/${guildId}/leave`)
            await engine.refreshAll()
            onClose()
            navigate({ name: 'home' })
          }}
        />
      ) : null}
      {confirm === 'delete' ? (
        <ConfirmDialog
          title={t('server.deleteTitle', { name: guild.name })}
          body={t('server.deleteBody')}
          confirmLabel={t('server.delete')}
          danger
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            await api.del(`/guilds/${guildId}`)
            await engine.refreshAll()
            onClose()
            navigate({ name: 'home' })
          }}
        />
      ) : null}
      {confirm === 'suite' ? (
        <ConfirmDialog
          title={t('server.suiteApply')}
          body={t('server.suiteBody')}
          confirmLabel={t('server.suiteApply')}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            for (const c of guild.channels) {
              await api.post(`/channels/${c.id}/reset`, { ciphersuite: suite })
              void engine.syncChannel(c.id)
            }
            onClose()
          }}
        />
      ) : null}
    </>
  )
}
