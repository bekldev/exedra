import { useEffect, useState } from 'react'
import { linkControlCode } from '@exedra/crypto'
import { type MessageKey, t } from '../i18n/index.ts'
import { isApiError } from '../lib/api.ts'
import { linkThisDevice } from '../lib/session.ts'
import { navigate } from '../lib/store.ts'
import { OnboardingFrame } from './Welcome.tsx'

/** Shown on the new device after it opened a link from the QR code. */
export function LinkDevice({
  target,
}: {
  target: { userId: string; linkId: string; secret: string }
}) {
  const [code, setCode] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)

  useEffect(() => {
    void linkControlCode(target.secret).then(setCode)
  }, [target.secret])

  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await linkThisDevice(target)
      navigate({ name: 'home' })
    } catch (err) {
      if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError'))
        setError('auth.cancelled')
      else if (isApiError(err, 'not_found') || isApiError(err, 'expired')) setError('link.expired')
      else if (isApiError(err, 'limit_reached')) setError('auth.deviceLimit')
      else setError('auth.failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <OnboardingFrame>
      <div className="onboarding-card">
        <div className="stack">
          <h1 className="headline-lg">{t('link.confirmTitle')}</h1>
          <p className="body-lg muted">{t('link.confirmIntro')}</p>
        </div>
        <div className="code-display" aria-label={t('link.controlCode')}>
          {code ?? '··· ···'}
        </div>
        <p className="body-sm muted">{t('link.ownKeys')}</p>
        {error ? (
          <p className="error-text" role="alert">
            {t(error)}
          </p>
        ) : null}
        <div className="stack">
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={confirm}
            disabled={busy || !code}
          >
            {busy ? t('auth.waiting') : t('link.confirmButton')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-block"
            onClick={() => navigate({ name: 'home' })}
          >
            {t('link.notMatching')}
          </button>
        </div>
      </div>
    </OnboardingFrame>
  )
}
