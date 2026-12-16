import { useEffect, useState } from 'react'
import type { InvitePreview } from '@exedra/protocol'
import { type MessageKey, formatDateTime, t } from '../i18n/index.ts'
import { api, isApiError } from '../lib/api.ts'
import { errorKey, useEngine } from '../lib/hooks.ts'
import { initials } from '../lib/device.ts'
import { navigate } from '../lib/store.ts'

export function JoinInvite({ guildId, code }: { guildId: string; code: string }) {
  const engine = useEngine()
  const [preview, setPreview] = useState<InvitePreview | null>(null)
  const [error, setError] = useState<MessageKey | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api
      .get<InvitePreview>(`/invites/${guildId}/${code}`)
      .then(setPreview)
      .catch((err: unknown) =>
        setError(
          isApiError(err, 'expired')
            ? 'invite.expired'
            : isApiError(err, 'not_found')
              ? 'invite.invalid'
              : errorKey(err),
        ),
      )
  }, [guildId, code])

  const join = async () => {
    setBusy(true)
    try {
      await api.post(`/invites/${guildId}/${code}`)
      await engine.refreshAll()
      const snap = await engine.refreshGuild(guildId)
      if (snap) for (const c of snap.channels) void engine.syncChannel(c.id)
      navigate({ name: 'guild', guildId, channelId: snap?.channels[0]?.id ?? null })
    } catch (err) {
      setError(isApiError(err, 'limit_reached') ? 'server.limit' : errorKey(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-inner">
        <div className="onboarding-card">
          {preview ? (
            <>
              <div className="row">
                <span className="server-mark" aria-hidden="true">
                  {initials(preview.guildName)}
                </span>
                <div>
                  <h1 className="headline-lg">{preview.guildName}</h1>
                  <p className="body-sm muted">
                    {t('home.memberCount', { count: preview.memberCount })}
                  </p>
                </div>
              </div>
              <p className="body-lg">{t('invite.joinIntro')}</p>
              <p className="body-sm muted">
                {t('invite.expires', { date: formatDateTime(preview.expiresAt) })}
              </p>
              <div className="row">
                <button type="button" className="btn btn-primary" onClick={join} disabled={busy}>
                  {t('server.join')}
                </button>
                <a className="btn btn-ghost" href="#/">
                  {t('common.cancel')}
                </a>
              </div>
            </>
          ) : error ? (
            <>
              <h1 className="headline-md">{t('invite.title')}</h1>
              <p className="error-text" role="alert">
                {t(error)}
              </p>
              <a className="btn btn-secondary" href="#/">
                {t('common.back')}
              </a>
            </>
          ) : (
            <p className="muted">{t('common.loading')}</p>
          )}
        </div>
      </div>
    </div>
  )
}
