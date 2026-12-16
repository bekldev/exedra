import { type FormEvent, useState } from 'react'
import { parseLinkUrl } from '@exedra/crypto'
import { BrandMark } from '../components/Brand.tsx'
import { type MessageKey, setLang, t, useLang } from '../i18n/index.ts'
import { isApiError } from '../lib/api.ts'
import { navigate } from '../lib/store.ts'
import { login, register } from '../lib/session.ts'

function passkeyError(err: unknown): MessageKey {
  if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError'))
    return 'auth.cancelled'
  if (isApiError(err, 'rate_limited')) return 'error.rateLimited'
  if (isApiError(err, 'limit_reached')) return 'auth.deviceLimit'
  if (isApiError(err, 'network')) return 'error.network'
  return 'auth.failed'
}

export function OnboardingFrame({ children }: { children: React.ReactNode }) {
  const lang = useLang()
  return (
    <div className="onboarding">
      <header className="onboarding-header">
        <div className="brand">
          <BrandMark />
          <span>Exedra</span>
        </div>
        <label className="row">
          <span className="sr-only">{t('settings.language')}</span>
          <select
            className="select"
            value={lang}
            onChange={(e) => setLang(e.target.value as 'de' | 'en')}
          >
            <option value="de">Deutsch</option>
            <option value="en">English</option>
          </select>
        </label>
      </header>
      <main className="onboarding-main">{children}</main>
      <footer className="onboarding-footer">{t('auth.footer')}</footer>
    </div>
  )
}

export function Welcome() {
  useLang()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState<'register' | 'login' | null>(null)
  const [error, setError] = useState<MessageKey | null>(null)
  const [linking, setLinking] = useState(false)
  const [linkText, setLinkText] = useState('')

  const onRegister = async (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setBusy('register')
    setError(null)
    try {
      await register(name.trim())
    } catch (err) {
      setError(passkeyError(err))
    } finally {
      setBusy(null)
    }
  }

  const onLogin = async () => {
    setBusy('login')
    setError(null)
    try {
      await login()
    } catch (err) {
      setError(passkeyError(err))
    } finally {
      setBusy(null)
    }
  }

  const onLink = (e: FormEvent) => {
    e.preventDefault()
    const target = parseLinkUrl(linkText)
    if (!target) {
      setError('link.invalid')
      return
    }
    navigate({ name: 'link', ...target })
  }

  if (linking) {
    return (
      <OnboardingFrame>
        <div className="onboarding-card">
          <div className="stack">
            <h1 className="headline-lg">{t('link.newTitle')}</h1>
            <p className="body-lg muted">{t('link.newIntro')}</p>
          </div>
          <ol className="steps">
            <li>
              <span className="num">1</span>
              <span>{t('link.newStep1')}</span>
            </li>
            <li>
              <span className="num">2</span>
              <span>{t('link.newStep2')}</span>
            </li>
            <li>
              <span className="num">3</span>
              <span>{t('link.newStep3')}</span>
            </li>
          </ol>
          <form className="stack" onSubmit={onLink}>
            <div className="field">
              <label htmlFor="link-input">{t('link.pasteLabel')}</label>
              <input
                id="link-input"
                className="input mono"
                value={linkText}
                onChange={(e) => setLinkText(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {error ? (
              <p className="error-text" role="alert">
                {t(error)}
              </p>
            ) : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={!linkText.trim()}>
              {t('link.continue')}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-block"
              onClick={() => setLinking(false)}
            >
              {t('common.back')}
            </button>
          </form>
        </div>
      </OnboardingFrame>
    )
  }

  return (
    <OnboardingFrame>
      <div className="onboarding-card">
        <div className="stack">
          <h1 className="display-lg">{t('auth.title')}</h1>
          <p className="body-lg muted">{t('auth.intro')}</p>
        </div>
        <form className="stack" onSubmit={onRegister}>
          <div className="field">
            <label htmlFor="display-name">{t('auth.displayName')}</label>
            <input
              id="display-name"
              className="input"
              value={name}
              maxLength={64}
              autoComplete="nickname"
              onChange={(e) => setName(e.target.value)}
            />
            <span className="hint">{t('auth.displayNameHint')}</span>
          </div>
          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={!name.trim() || busy !== null}
          >
            {busy === 'register' ? t('auth.waiting') : t('auth.create')}
          </button>
        </form>
        {error ? (
          <p className="error-text" role="alert">
            {t(error)}
          </p>
        ) : null}
        <div className="divider-text">{t('auth.haveAccount')}</div>
        <div className="stack">
          <button
            type="button"
            className="btn btn-secondary btn-block"
            onClick={onLogin}
            disabled={busy !== null}
          >
            {busy === 'login' ? t('auth.waiting') : t('auth.login')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-block"
            onClick={() => setLinking(true)}
          >
            {t('auth.linkExisting')}
          </button>
        </div>
      </div>
    </OnboardingFrame>
  )
}
