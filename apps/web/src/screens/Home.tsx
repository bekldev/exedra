import { Menu } from 'lucide-react'
import { Avatar } from '../components/Avatar.tsx'
import { t } from '../i18n/index.ts'
import { initials } from '../lib/device.ts'
import { dmPeer, useDmName, useVerified } from '../lib/hooks.ts'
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
  const spaces = useApp((s) => s.spaces)
  const unread = useApp((s) => s.unread)
  const dmName = useDmName()
  const isVerified = useVerified()
  const all = Object.values(spaces).sort((a, b) => a.joinedAt - b.joinedAt)
  const guilds = all.filter((s) => s.kind === 'guild')
  const dms = all.filter((s) => s.kind === 'dm')
  const unreadIn = (channels: { id: string }[]) =>
    channels.reduce((n, c) => n + (unread[c.id] ?? 0), 0)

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
              {t('home.servers', { count: guilds.length })}
            </h2>
            {guilds.length === 0 ? (
              <p className="muted">{t('home.noServers')}</p>
            ) : (
              <ul className="card-list">
                {guilds.map((g) => {
                  const count = unreadIn(g.channels)
                  const name = g.name ?? t('space.waitingName')
                  return (
                    <li key={g.spaceId}>
                      <a className="card-row" href={`#/g/${g.spaceId}`}>
                        <span className="server-mark" aria-hidden="true">
                          {initials(name)}
                        </span>
                        <span className="grow">
                          <span className="title-md">{name}</span>
                          <span className="body-sm muted">
                            {t(ROLE_LABEL[g.myRole])}
                            {` · ${t('home.memberCount', {
                              count: g.members.filter((m) => !m.left).length,
                            })}`}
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
            {dms.length === 0 ? (
              <p className="muted">{t('dm.none')}</p>
            ) : (
              <ul className="card-list">
                {dms.map((d) => {
                  const peer = dmPeer(d)
                  const count = unreadIn(d.channels)
                  return (
                    <li key={d.spaceId}>
                      <a className="card-row" href={`#/dm/${d.spaceId}`}>
                        <Avatar name={dmName(d.spaceId)} />
                        <span className="grow title-md">{dmName(d.spaceId)}</span>
                        {peer && isVerified(d.spaceId, peer.memberId) ? (
                          <span className="badge badge-verified">{t('safety.verified')}</span>
                        ) : null}
                        {!peer ? <span className="badge">{t('dm.pending')}</span> : null}
                        {count > 0 ? <span className="badge badge-count">{count}</span> : null}
                      </a>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>
      </div>
    </>
  )
}
