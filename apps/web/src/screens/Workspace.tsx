import { useEffect, useState } from 'react'
import { MessageSquare, Pencil, Plus, Settings, Trash2, Volume2 } from 'lucide-react'
import type { ChannelInfo, GuildSnapshot } from '@exedra/protocol'
import { Avatar } from '../components/Avatar.tsx'
import { t, useLang } from '../i18n/index.ts'
import { api } from '../lib/api.ts'
import { initials } from '../lib/device.ts'
import { useEngine, useNames } from '../lib/hooks.ts'
import { leaveCall, useActiveCall } from '../lib/activeCall.ts'
import { navigate, store, useApp } from '../lib/store.ts'
import { CallView } from './CallView.tsx'
import { ChannelView } from './ChannelView.tsx'
import {
  ChannelDialog,
  ConfirmDialog,
  CreateServerDialog,
  JoinServerDialog,
  ServerDialog,
} from './Dialogs.tsx'
import { Home } from './Home.tsx'
import { JoinInvite } from './JoinInvite.tsx'
import { Settings as SettingsPage } from './Settings.tsx'

type Modal =
  | { kind: 'create-server' }
  | { kind: 'join-server' }
  | { kind: 'create-channel'; guildId: string }
  | { kind: 'rename-channel'; guildId: string; channel: ChannelInfo }
  | { kind: 'delete-channel'; guildId: string; channel: ChannelInfo }
  | { kind: 'server'; guildId: string }
  | null

function Rail({ onAdd, onJoin }: { onAdd: () => void; onJoin: () => void }) {
  const route = useApp((s) => s.route)
  const me = useApp((s) => s.me)
  const unread = useApp((s) => s.unread)
  const guilds = useApp((s) => s.guilds)
  const activeGuild = route.name === 'guild' ? route.guildId : null
  const homeActive = route.name === 'home' || route.name === 'dm'
  return (
    <nav className="rail" aria-label={t('nav.servers')}>
      <div className="rail-item">
        {homeActive ? <span className="rail-marker" aria-hidden="true" /> : null}
        <a
          href="#/"
          className="rail-btn"
          aria-current={homeActive ? 'true' : undefined}
          aria-label={t('nav.home')}
          title={t('nav.home')}
        >
          <MessageSquare size={20} strokeWidth={1.5} aria-hidden="true" />
        </a>
      </div>
      <div className="rail-sep" aria-hidden="true" />
      {me?.guilds.map((g) => {
        const snap = guilds[g.id]
        const hasUnread = snap?.channels.some((c) => (unread[c.id] ?? 0) > 0)
        const active = activeGuild === g.id
        return (
          <div className="rail-item" key={g.id}>
            {active ? (
              <span className="rail-marker" aria-hidden="true" />
            ) : hasUnread ? (
              <span className="rail-marker unread" aria-hidden="true" />
            ) : null}
            <a
              href={`#/g/${g.id}`}
              className="rail-btn"
              aria-current={active ? 'true' : undefined}
              aria-label={hasUnread ? t('nav.serverUnread', { name: g.name }) : g.name}
              title={g.name}
            >
              {initials(g.name)}
            </a>
          </div>
        )
      })}
      <div className="rail-sep" aria-hidden="true" />
      <button
        type="button"
        className="rail-btn dashed"
        aria-label={t('nav.addServer')}
        title={t('nav.addServer')}
        onClick={onAdd}
      >
        <Plus size={20} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="rail-btn dashed"
        aria-label={t('server.joinTitle')}
        title={t('server.joinTitle')}
        onClick={onJoin}
      >
        <span aria-hidden="true">↵</span>
      </button>
    </nav>
  )
}

function AccountBar() {
  const me = useApp((s) => s.me)
  if (!me) return null
  return (
    <div className="account-bar">
      <div className="who">
        <Avatar name={me.displayName} self small />
        <div>
          <span className="label-md">{me.displayName}</span>
          <span className="label-md muted">{t('account.passkeyActive')}</span>
        </div>
      </div>
      <a
        href="#/settings"
        className="icon-btn"
        aria-label={t('nav.settings')}
        title={t('nav.settings')}
      >
        <Settings size={18} strokeWidth={1.5} aria-hidden="true" />
      </a>
    </div>
  )
}

function GuildSidebar({ guild, onModal }: { guild: GuildSnapshot; onModal: (m: Modal) => void }) {
  const route = useApp((s) => s.route)
  const unread = useApp((s) => s.unread)
  const calls = useApp((s) => s.calls)
  const names = useNames()
  const canManage = guild.myRole === 'owner' || guild.myRole === 'admin'
  const activeChannel = route.name === 'guild' ? route.channelId : null
  const text = guild.channels.filter((c) => c.kind === 'text')
  const voice = guild.channels.filter((c) => c.kind === 'voice')

  const item = (c: ChannelInfo) => {
    const current = activeChannel === c.id
    const count = unread[c.id] ?? 0
    const participants = calls[c.id] ?? []
    return (
      <li key={c.id}>
        <div className="row">
          <a
            href={`#/g/${guild.id}/${c.id}`}
            className="nav-item"
            aria-current={current ? 'page' : undefined}
          >
            <span className="label">
              {c.kind === 'text' ? (
                <span className="hash" aria-hidden="true">
                  #
                </span>
              ) : (
                <Volume2 size={16} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{c.name}</span>
            </span>
            {count > 0 ? (
              <span className="badge badge-count" aria-label={t('nav.unreadCount', { count })}>
                {count}
              </span>
            ) : participants.length > 0 ? (
              <span
                className="label-md"
                aria-label={t('call.inCall', { count: participants.length })}
              >
                {participants.length}
              </span>
            ) : null}
          </a>
          {canManage && current ? (
            <>
              <button
                type="button"
                className="icon-btn"
                aria-label={t('channel.renameTitle')}
                onClick={() => onModal({ kind: 'rename-channel', guildId: guild.id, channel: c })}
              >
                <Pencil size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t('channel.delete')}
                onClick={() => onModal({ kind: 'delete-channel', guildId: guild.id, channel: c })}
              >
                <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </>
          ) : null}
        </div>
        {participants.length > 0 ? (
          <div className="nav-sub">
            {participants.map((p) => (
              <span key={p.deviceId}>{names(p.userId)}</span>
            ))}
          </div>
        ) : null}
      </li>
    )
  }

  return (
    <aside className="sidebar" aria-label={t('nav.channelsOf', { name: guild.name })}>
      <div className="sidebar-header">
        <h2>{guild.name}</h2>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('server.settingsTitle')}
          title={t('server.settingsTitle')}
          onClick={() => onModal({ kind: 'server', guildId: guild.id })}
        >
          <Settings size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <nav className="sidebar-body" aria-label={t('nav.channels')}>
        <div>
          <div className="section-head">
            <span>{t('nav.textChannels')}</span>
            {canManage ? (
              <button
                type="button"
                className="icon-btn"
                aria-label={t('channel.createTitle')}
                onClick={() => onModal({ kind: 'create-channel', guildId: guild.id })}
              >
                <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <ul className="nav-list">{text.map(item)}</ul>
        </div>
        <div>
          <div className="section-head">
            <span>{t('nav.voiceChannels')}</span>
          </div>
          <ul className="nav-list">
            {voice.length > 0 ? (
              voice.map(item)
            ) : (
              <li className="body-sm muted nav-item">{t('nav.noVoice')}</li>
            )}
          </ul>
        </div>
      </nav>
      <AccountBar />
    </aside>
  )
}

function DmSidebar() {
  const me = useApp((s) => s.me)
  const route = useApp((s) => s.route)
  const unread = useApp((s) => s.unread)
  const verified = useApp((s) => s.verified)
  return (
    <aside className="sidebar" aria-label={t('nav.directMessages')}>
      <div className="sidebar-header">
        <h2>{t('nav.directMessages')}</h2>
      </div>
      <nav className="sidebar-body">
        <ul className="nav-list">
          {me?.dms.length ? (
            me.dms.map((d) => (
              <li key={d.channelId}>
                <a
                  href={`#/dm/${d.channelId}`}
                  className="nav-item"
                  aria-current={
                    route.name === 'dm' && route.channelId === d.channelId ? 'page' : undefined
                  }
                >
                  <span className="label">
                    <Avatar name={d.peerName} small />
                    <span>{d.peerName}</span>
                  </span>
                  {(unread[d.channelId] ?? 0) > 0 ? (
                    <span className="badge badge-count">{unread[d.channelId]}</span>
                  ) : verified[d.peerId] ? (
                    <span className="sr-only">{t('safety.verified')}</span>
                  ) : null}
                </a>
              </li>
            ))
          ) : (
            <li className="body-sm muted">{t('dm.none')}</li>
          )}
        </ul>
      </nav>
      <AccountBar />
    </aside>
  )
}

function callHref(channelId: string): string {
  for (const g of Object.values(store.get().guilds)) {
    if (g.channels.some((c) => c.id === channelId)) return `#/g/${g.id}/${channelId}`
  }
  return '#/'
}

export function Workspace() {
  useLang()
  const engine = useEngine()
  const route = useApp((s) => s.route)
  const guilds = useApp((s) => s.guilds)
  const online = useApp((s) => s.online)
  const [modal, setModal] = useState<Modal>(null)
  const [drawer, setDrawer] = useState(false)
  const call = useActiveCall()

  const guild = route.name === 'guild' ? guilds[route.guildId] : undefined
  const channel =
    route.name === 'guild' && guild
      ? (guild.channels.find((c) => c.id === route.channelId) ??
        guild.channels.find((c) => c.kind === 'text'))
      : undefined
  const activeChannelId = route.name === 'dm' ? route.channelId : (channel?.id ?? null)

  useEffect(() => {
    engine.setActiveChannel(activeChannelId)
    setDrawer(false)
  }, [engine, activeChannelId])

  useEffect(() => {
    if (route.name === 'guild' && guild && channel && route.channelId !== channel.id) {
      navigate({ name: 'guild', guildId: guild.id, channelId: channel.id })
    }
  }, [route, guild, channel])

  let content: React.ReactNode
  if (route.name === 'settings') content = <SettingsPage onMenu={() => setDrawer(true)} />
  else if (route.name === 'invite')
    content = <JoinInvite guildId={route.guildId} code={route.code} />
  else if (route.name === 'dm')
    content = (
      <ChannelView
        key={route.channelId}
        channelId={route.channelId}
        onMenu={() => setDrawer(true)}
      />
    )
  else if (route.name === 'guild' && guild && channel)
    content =
      channel.kind === 'voice' ? (
        <CallView key={channel.id} guild={guild} channel={channel} onMenu={() => setDrawer(true)} />
      ) : (
        <ChannelView
          key={channel.id}
          channelId={channel.id}
          guild={guild}
          channel={channel}
          onMenu={() => setDrawer(true)}
        />
      )
  else if (route.name === 'guild' && !guild)
    content = (
      <div className="empty">
        <p className="muted">{t('common.loading')}</p>
      </div>
    )
  else
    content = (
      <Home
        onMenu={() => setDrawer(true)}
        onCreate={() => setModal({ kind: 'create-server' })}
        onJoin={() => setModal({ kind: 'join-server' })}
      />
    )

  return (
    <div className="workspace">
      {drawer ? (
        <div className="drawer-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />
      ) : null}
      <div className={`nav-drawer${drawer ? ' open' : ''}`}>
        <Rail
          onAdd={() => setModal({ kind: 'create-server' })}
          onJoin={() => setModal({ kind: 'join-server' })}
        />
        {guild ? <GuildSidebar guild={guild} onModal={setModal} /> : <DmSidebar />}
      </div>
      <div className="main">
        {!online ? (
          <div className="banner banner-error" role="status">
            {t('connection.offline')}
          </div>
        ) : null}
        {call && call.channelId !== activeChannelId ? (
          <div className="banner" role="status">
            <span>{t('call.ongoing')}</span>
            <a className="btn btn-secondary btn-small" href={callHref(call.channelId)}>
              {t('call.back')}
            </a>
            <button
              type="button"
              className="btn btn-danger btn-small"
              onClick={() => void leaveCall()}
            >
              {t('call.leave')}
            </button>
          </div>
        ) : null}
        {content}
      </div>
      {modal?.kind === 'create-server' ? (
        <CreateServerDialog onClose={() => setModal(null)} />
      ) : null}
      {modal?.kind === 'join-server' ? <JoinServerDialog onClose={() => setModal(null)} /> : null}
      {modal?.kind === 'server' ? (
        <ServerDialog guildId={modal.guildId} onClose={() => setModal(null)} />
      ) : null}
      {modal?.kind === 'create-channel' ? (
        <ChannelDialog guildId={modal.guildId} onClose={() => setModal(null)} />
      ) : null}
      {modal?.kind === 'rename-channel' ? (
        <ChannelDialog
          guildId={modal.guildId}
          channel={modal.channel}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal?.kind === 'delete-channel' ? (
        <ConfirmDialog
          title={t('channel.deleteTitle', { name: modal.channel.name })}
          body={t('channel.deleteBody')}
          confirmLabel={t('channel.delete')}
          danger
          onClose={() => setModal(null)}
          onConfirm={async () => {
            await api.del(`/guilds/${modal.guildId}/channels/${modal.channel.id}`)
            await engine.refreshGuild(modal.guildId)
            navigate({ name: 'guild', guildId: modal.guildId, channelId: null })
          }}
        />
      ) : null}
    </div>
  )
}
