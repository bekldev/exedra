import { useEffect } from 'react'
import { t, useLang } from './i18n/index.ts'
import { bootstrap } from './lib/session.ts'
import { parseRoute, store, useApp } from './lib/store.ts'
import { LinkDevice } from './screens/LinkDevice.tsx'
import { Locked } from './screens/Locked.tsx'
import { Welcome } from './screens/Welcome.tsx'
import { Workspace } from './screens/Workspace.tsx'

export function App() {
  useLang()
  const phase = useApp((s) => s.phase)
  const route = useApp((s) => s.route)
  const notice = useApp((s) => s.notice)

  useEffect(() => {
    const onHash = () => store.set({ route: parseRoute(location.hash) })
    window.addEventListener('hashchange', onHash)
    void bootstrap()
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  if (phase === 'loading' || phase === 'starting') {
    return (
      <div className="onboarding">
        <main className="onboarding-main">
          <p className="muted" role="status">
            {phase === 'starting' ? t('app.preparing') : t('common.loading')}
          </p>
        </main>
      </div>
    )
  }

  if (phase === 'signedOut') {
    if (route.name === 'link') return <LinkDevice target={route} />
    return (
      <>
        {notice ? (
          <div className="banner banner-error" role="alert">
            {t('error.generic')}
          </div>
        ) : null}
        <Welcome />
      </>
    )
  }

  if (phase === 'locked') return <Locked />

  return <Workspace />
}
