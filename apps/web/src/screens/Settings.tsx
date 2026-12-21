import { type FormEvent, useState } from 'react'
import { ArrowLeft, Menu, QrCode } from 'lucide-react'
import { type Lang, type MessageKey, formatDate, setLang, t, useLang } from '../i18n/index.ts'
import { errorKey, useEngine } from '../lib/hooks.ts'
import { deleteAccount, forgetThisDevice, logout } from '../lib/session.ts'
import { useApp } from '../lib/store.ts'
import { type Theme, applyTheme, getTheme } from '../lib/theme.ts'
import { ConfirmDialog, LinkQrDialog, RecoveryCodeDialog } from './Dialogs.tsx'

const PUSH_STATUS = {
  starting: 'push.starting',
  on: 'push.on',
  off: 'push.off',
  ask: 'push.off',
  denied: 'push.denied',
  install: 'push.install',
  unsupported: 'push.unsupported',
} as const

export function Settings({ onMenu }: { onMenu: () => void }) {
  const lang = useLang()
  const engine = useEngine()
  const me = useApp((s) => s.account)!
  const push = useApp((s) => s.push)
  const share = useApp((s) => s.share)
  const [shareError, setShareError] = useState<MessageKey | null>(null)
  /** Choices that are still being saved. */
  const [saving, setSaving] = useState<Record<string, boolean>>({})
  const [theme, setThemeState] = useState<Theme>(getTheme())
  const [name, setName] = useState(me.displayName)
  const [newCode, setNewCode] = useState(false)
  const [removeCode, setRemoveCode] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const [qr, setQr] = useState(false)
  const [removeDevice, setRemoveDevice] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const saveName = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    try {
      await engine.setDisplayName(name.trim())
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      setError(errorKey(err))
    }
  }

  const today = Math.floor(Date.now() / 86_400_000)
  const lastSeen = (day: number) =>
    day >= today
      ? t('devices.activeToday')
      : t('devices.lastActive', { date: formatDate(day * 86_400_000) })

  return (
    <>
      <header className="main-header">
        <div className="row">
          <button
            type="button"
            className="icon-btn mobile-only"
            aria-label={t('nav.openMenu')}
            onClick={onMenu}
          >
            <Menu size={20} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <div className="titles">
            <h1 className="headline-md">{t('settings.title')}</h1>
            <p className="body-sm muted">{t('settings.subtitle', { name: me.displayName })}</p>
          </div>
        </div>
        <a className="btn btn-ghost btn-small desktop-only" href="#/">
          <ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />
          {t('settings.back')}
        </a>
      </header>
      <div className="page">
        <div className="page-inner">
          <section className="settings-section" aria-labelledby="settings-profile">
            <h2 id="settings-profile" className="title-lg">
              {t('settings.profile')}
            </h2>
            <form className="stack" onSubmit={saveName}>
              <div className="field">
                <label htmlFor="settings-name">{t('auth.displayName')}</label>
                <input
                  id="settings-name"
                  className="input"
                  value={name}
                  maxLength={64}
                  onChange={(e) => setName(e.target.value)}
                />
                <span className="hint">{t('settings.nameEncrypted')}</span>
              </div>
              <div className="row">
                <button
                  type="submit"
                  className="btn btn-secondary"
                  disabled={!name.trim() || name.trim() === me.displayName}
                >
                  {t('common.save')}
                </button>
                {saved ? (
                  <span className="body-sm muted" role="status">
                    {t('common.saved')}
                  </span>
                ) : null}
              </div>
              {error ? (
                <p className="error-text" role="alert">
                  {t(error)}
                </p>
              ) : null}
            </form>
          </section>

          <section className="settings-section" aria-labelledby="settings-appearance">
            <h2 id="settings-appearance" className="title-lg">
              {t('settings.appearance')}
            </h2>
            <div className="field">
              <label htmlFor="settings-lang">{t('settings.language')}</label>
              <span className="hint">{t('settings.languageHint')}</span>
              <select
                id="settings-lang"
                className="select"
                value={lang}
                onChange={(e) => setLang(e.target.value as Lang)}
              >
                <option value="de">Deutsch</option>
                <option value="en">English</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="settings-theme">{t('settings.theme')}</label>
              <span className="hint">{t('settings.themeHint')}</span>
              <select
                id="settings-theme"
                className="select"
                value={theme}
                onChange={(e) => {
                  const v = e.target.value as Theme
                  setThemeState(v)
                  applyTheme(v)
                }}
              >
                <option value="system">{t('settings.themeSystem')}</option>
                <option value="light">{t('settings.themeLight')}</option>
                <option value="dark">{t('settings.themeDark')}</option>
              </select>
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-share">
            <div>
              <h2 id="settings-share" className="title-lg">
                {t('share.title')}
              </h2>
              <p className="body-sm muted">{t('share.intro')}</p>
            </div>
            {(['online', 'typing'] as const).map((what) => (
              <label key={what} className="check">
                <input
                  type="checkbox"
                  checked={saving[what] ?? share[what]}
                  onChange={(e) => {
                    const on = e.target.checked
                    setShareError(null)
                    setSaving((s) => ({ ...s, [what]: on }))
                    engine
                      .setShare({ [what]: on })
                      .catch((err: unknown) => setShareError(errorKey(err)))
                      .finally(() =>
                        setSaving((s) =>
                          Object.fromEntries(Object.entries(s).filter(([k]) => k !== what)),
                        ),
                      )
                  }}
                />
                <span>{t(what === 'online' ? 'share.online' : 'share.typing')}</span>
              </label>
            ))}
            {shareError ? (
              <p className="body-sm error-text" role="alert">
                {t(shareError)}
              </p>
            ) : null}
          </section>

          <section className="settings-section" aria-labelledby="settings-push">
            <div>
              <h2 id="settings-push" className="title-lg">
                {t('push.title')}
              </h2>
              <p className="body-sm muted">{t('push.intro')}</p>
            </div>
            <p className="body-sm" role="status">
              {t(PUSH_STATUS[push])}
            </p>
            {push === 'on' ? (
              <div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void engine.push.disable()}
                >
                  {t('push.disable')}
                </button>
              </div>
            ) : push === 'off' || push === 'ask' ? (
              <div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void engine.push.enable()}
                >
                  {t('push.enable')}
                </button>
              </div>
            ) : null}
          </section>

          <section className="settings-section" aria-labelledby="settings-devices">
            <div className="row-between">
              <div>
                <h2 id="settings-devices" className="title-lg">
                  {t('devices.title')}
                </h2>
                <p className="body-sm muted">{t('devices.intro')}</p>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setQr(true)}>
                <QrCode size={16} strokeWidth={1.5} aria-hidden="true" />
                {t('devices.link')}
              </button>
            </div>
            <ul className="card-list">
              {me.devices.map((d) => (
                <li key={d.id} className="card-row">
                  <span className="grow">
                    <span className="title-md">{d.label || t('devices.unnamed')}</span>
                    <span className="body-sm muted">
                      {d.id === me.deviceId ? t('devices.thisDevice') : lastSeen(d.lastSeenDay)}
                    </span>
                  </span>
                  {d.id !== me.deviceId ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-small error-text"
                      onClick={() => setRemoveDevice(d.id)}
                    >
                      {t('devices.remove')}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>

          <section className="settings-section" aria-labelledby="settings-recovery">
            <div>
              <h2 id="settings-recovery" className="title-lg">
                {t('recovery.title')}
              </h2>
              <p className="body-sm muted">{t('recovery.intro')}</p>
            </div>
            {me.recoveryCode ? (
              <p className="body-sm">{t('recovery.active')}</p>
            ) : !me.passkeyUnlock ? (
              <p className="body-sm">{t('settings.noPasskeyUnlock')}</p>
            ) : null}
            <div className="row">
              <button type="button" className="btn btn-secondary" onClick={() => setNewCode(true)}>
                {me.recoveryCode ? t('recovery.renew') : t('recovery.create')}
              </button>
              {me.recoveryCode ? (
                <button
                  type="button"
                  className="btn btn-ghost error-text"
                  onClick={() => setRemoveCode(true)}
                >
                  {t('recovery.remove')}
                </button>
              ) : null}
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-account">
            <h2 id="settings-account" className="title-lg">
              {t('settings.account')}
            </h2>
            <div className="row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => (me.passkeyUnlock ? void logout() : setConfirmLogout(true))}
              >
                {t('settings.logout')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={async () => {
                  await engine.removeDevice(me.deviceId).catch(() => undefined)
                  await forgetThisDevice()
                }}
              >
                {t('devices.unlinkThis')}
              </button>
            </div>
            <div className="danger-zone">
              <h3 className="title-md error-text">{t('account.deleteTitle')}</h3>
              <p className="body-sm">{t('account.deleteBody')}</p>
              <div>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('account.delete')}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
      {qr ? <LinkQrDialog onClose={() => setQr(false)} /> : null}
      {removeDevice ? (
        <ConfirmDialog
          title={t('devices.removeTitle')}
          body={
            t('devices.removeBody') +
            (engine.endsRecoveryCode(removeDevice) ? ` ${t('devices.removeEndsCode')}` : '')
          }
          confirmLabel={t('devices.remove')}
          danger
          onClose={() => setRemoveDevice(null)}
          onConfirm={async () => {
            await engine.removeDevice(removeDevice)
          }}
        />
      ) : null}
      {newCode ? <RecoveryCodeDialog onClose={() => setNewCode(false)} /> : null}
      {removeCode ? (
        <ConfirmDialog
          title={t('recovery.removeTitle')}
          body={t(me.passkeyUnlock ? 'recovery.removeBody' : 'recovery.removeBodyNoPasskey')}
          confirmLabel={t('recovery.remove')}
          danger
          onClose={() => setRemoveCode(false)}
          onConfirm={() => engine.removeRecoveryCode()}
        />
      ) : null}
      {confirmLogout ? (
        <ConfirmDialog
          title={t('settings.logout')}
          body={t(me.recoveryCode ? 'settings.logoutWithCode' : 'settings.logoutNoUnlock')}
          confirmLabel={t('settings.logout')}
          danger={!me.recoveryCode}
          onClose={() => setConfirmLogout(false)}
          onConfirm={() => logout()}
        />
      ) : null}
      {confirmDelete ? (
        <ConfirmDialog
          title={t('account.deleteTitle')}
          body={t('account.deleteConfirm')}
          confirmLabel={t('account.delete')}
          danger
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => deleteAccount()}
        />
      ) : null}
    </>
  )
}
