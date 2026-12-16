import { Menu } from 'lucide-react'
import { Avatar } from '../components/Avatar.tsx'
import { t } from '../i18n/index.ts'
import { initials } from '../lib/device.ts'
import { useApp } from '../lib/store.ts'

const ROLE_LABEL = { owner: 'role.owner', admin: 'role.admin', member: 'role.member' } as const

export function Home({
  onMenu,
  onCreate,
  onJoin,
}: {
  onMenu: () => void
  onCreate: () => void
  onJoin: () => void
}) {
  const me = useApp((s) => s.me)!
  const guilds = useApp((s) => s.guilds)
  const unread = useApp((s) => s.unread)
  const verified = useApp((s) => s.verified)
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
          <h1 className="headline-md">{t('home.title')}</h1>
        </div>
        <div className="actions">
          <button type="button" className="btn btn-secondary btn-small" onClick={onJoin}>
            {t('server.joinTitle')}
          </button>
          <button type="button" className="btn btn-primary btn-small" onClick={onCreate}>
            {t('server.createTitle')}
          </button>
        </div>
      </header>
      <div className="page">
        <div className="page-inner">
          <section className="stack" aria-labelledby="home-servers">
            <h2 id="home-servers" className="title-lg">
              {t('home.servers', { count: me.guilds.length })}
            </h2>
            {me.guilds.length === 0 ? (
              <p className="muted">{t('home.noServers')}</p>
            ) : (
              <ul className="card-list">
                {me.guilds.map((g) => {
                  const snap = guilds[g.id]
                  const count = snap?.channels.reduce((n, c) => n + (unread[c.id] ?? 0), 0) ?? 0
                  return (
                    <li key={g.id}>
                      <a className="card-row" href={`#/g/${g.id}`}>
                        <span className="server-mark" aria-hidden="true">
                          {initials(g.name)}
                        </span>
                        <span className="grow">
                          <span className="title-md">{g.name}</span>
                          <span className="body-sm muted">
                            {t(ROLE_LABEL[g.role])}
                            {snap
                              ? ` · ${t('home.memberCount', { count: snap.members.length })}`
                              : ''}
                          </span>
                        </span>
                        {count > 0 ? (
                          <span className="badge badge-count">{t('home.newCount', { count })}</span>
                        ) : null}
                      </a>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
          <section className="stack" aria-labelledby="home-dms">
            <h2 id="home-dms" className="title-lg">
              {t('nav.directMessages')}
            </h2>
            {me.dms.length === 0 ? (
              <p className="muted">{t('dm.none')}</p>
            ) : (
              <ul className="card-list">
                {me.dms.map((d) => (
                  <li key={d.channelId}>
                    <a className="card-row" href={`#/dm/${d.channelId}`}>
                      <Avatar name={d.peerName} />
                      <span className="grow title-md">{d.peerName}</span>
                      {verified[d.peerId] ? (
                        <span className="badge badge-verified">{t('safety.verified')}</span>
                      ) : null}
                      {(unread[d.channelId] ?? 0) > 0 ? (
                        <span className="badge badge-count">{unread[d.channelId]}</span>
                      ) : null}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </>
  )
}
