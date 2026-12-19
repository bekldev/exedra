import { type FormEvent, useState } from 'react'
import { isRecoveryCode, parseLinkUrl } from '@exedra/crypto'
import { type MessageKey, t } from '../i18n/index.ts'
import { isApiError } from '../lib/api.ts'
import { login, logout, unlockWithLink, unlockWithRecoveryCode } from '../lib/session.ts'
import { useApp } from '../lib/store.ts'
import { OnboardingFrame } from './Welcome.tsx'

/**
 * Signed in, but this device does not hold the account key: the passkey could not derive it, or
 * this browser never had it. A recovery code opens it, or another device hands it over with a link.
 */
export function Locked() {
  const route = useApp((s) => s.route)
  const [linkText, setLinkText] = useState(
    route.name === 'link' ? `#/link/${route.accountId}/${route.linkId}/${route.secret}` : '',
  )
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)

  const run = async (task: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await task()
    } catch (err) {
      if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
        setError('auth.cancelled')
      } else if (isApiError(err, 'not_found') || isApiError(err, 'expired')) {
        setError('link.expired')
      } else if (err instanceof Error && err.message === 'other_account') {
        setError('locked.otherAccount')
      } else if (err instanceof Error && err.message === 'no_recovery_code') {
        setError('locked.noCode')
      } else if (err instanceof Error && err.message === 'wrong_recovery_code') {
        setError('locked.wrongCode')
      } else {
        setError('auth.failed')
      }
    } finally {
      setBusy(false)
    }
  }

  const onLink = (e: FormEvent) => {
    e.preventDefault()
    const target = parseLinkUrl(linkText)
    if (!target) {
      setError('link.invalid')
      return
    }
    void run(() => unlockWithLink(target))
  }

  const onCode = (e: FormEvent) => {
    e.preventDefault()
    if (!isRecoveryCode(code)) {
      setError('locked.wrongCode')
      return
    }
    void run(() => unlockWithRecoveryCode(code))
  }

  return (
    <OnboardingFrame>
      <div className="onboarding-card">
        <div className="stack">
          <h1 className="headline-lg">{t('locked.title')}</h1>
          <p className="body-lg muted">{t('locked.intro')}</p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-block"
          onClick={() => void run(login)}
          disabled={busy}
        >
          {busy ? t('auth.waiting') : t('locked.passkey')}
        </button>
        <div className="divider-text">{t('locked.orLink')}</div>
        <form className="stack" onSubmit={onCode}>
          <div className="field">
            <label htmlFor="unlock-code">{t('recovery.code')}</label>
            <input
              id="unlock-code"
              className="input mono"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
            />
          </div>
          <button
            type="submit"
            className="btn btn-secondary btn-block"
            disabled={busy || !code.trim()}
          >
            {t('locked.unlockCode')}
          </button>
        </form>
        <div className="divider-text">{t('locked.orLink')}</div>
        <form className="stack" onSubmit={onLink}>
          <p className="body-sm muted">{t('locked.linkHint')}</p>
          <div className="field">
            <label htmlFor="unlock-link">{t('link.pasteLabel')}</label>
            <input
              id="unlock-link"
              className="input mono"
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <button
            type="submit"
            className="btn btn-secondary btn-block"
            disabled={busy || !linkText.trim()}
          >
            {t('locked.unlock')}
          </button>
        </form>
        {error ? (
          <p className="error-text" role="alert">
            {t(error)}
          </p>
        ) : null}
        <button type="button" className="btn btn-ghost btn-block" onClick={() => void logout()}>
          {t('settings.logout')}
        </button>
      </div>
    </OnboardingFrame>
  )
}
