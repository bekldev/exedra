import { useEffect, useState } from 'react'
import { MessageSquare, Pencil, Plus, Settings, Trash2, Volume2 } from 'lucide-react'
import { Avatar } from '../components/Avatar.tsx'
import { type MessageKey, t, useLang } from '../i18n/index.ts'
import { initials } from '../lib/device.ts'
import { dmPeer, useDmName, useEngine, useNames, useVerified } from '../lib/hooks.ts'
import { leaveCall, useActiveCall } from '../lib/activeCall.ts'
import { markAsked, savePushTexts, shouldAsk } from '../lib/push.ts'
import {
  type ChannelView as ChannelInfo,
  type SpaceView,
  navigate,
  store,
  useApp,
} from '../lib/store.ts'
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
  | { kind: 'create-channel'; spaceId: string }
  | { kind: 'rename-channel'; spaceId: string; channel: ChannelInfo }
  | { kind: 'delete-channel'; spaceId: string; channel: ChannelInfo }
  | { kind: 'server'; spaceId: string }
  | null

function Rail({ onAdd, onJoin }: { onAdd: () => void; onJoin: () => void }) {
  const route = useApp((s) => s.route)
  const unread = useApp((s) => s.unread)
  const spaces = useApp((s) => s.spaces)
  const guilds = Object.values(spaces)
    .filter((g) => g.kind === 'guild')
    .sort((a, b) => a.joinedAt - b.joinedAt)
  const activeGuild = route.name === 'guild' ? route.spaceId : null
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
      {guilds.map((g) => {
        const hasUnread = g.channels.some((c) => (unread[c.id] ?? 0) > 0)
        const active = activeGuild === g.spaceId
        const name = g.name ?? t('space.waitingName')
        return (
          <div className="rail-item" key={g.spaceId}>
            {active ? (
              <span className="rail-marker" aria-hidden="true" />
            ) : hasUnread ? (
              <span className="rail-marker unread" aria-hidden="true" />
            ) : null}
            <a
              href={`#/g/${g.spaceId}`}
              className="rail-btn"
              aria-current={active ? 'true' : undefined}
              aria-label={hasUnread ? t('nav.serverUnread', { name }) : name}
              title={name}
            >
              {initials(name)}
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
  const account = useApp((s) => s.account)
  if (!account) return null
  return (
    <div className="account-bar">
      <div className="who">
        <Avatar name={account.displayName} self small />
        <div>
          <span className="label-md">{account.displayName}</span>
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

function GuildSidebar({ guild, onModal }: { guild: SpaceView; onModal: (m: Modal) => void }) {
  const route = useApp((s) => s.route)
  const unread = useApp((s) => s.unread)
  const mentioned = useApp((s) => s.mentioned)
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
            href={`#/g/${guild.spaceId}/${c.id}`}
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
              <span>{c.name ?? '…'}</span>
            </span>
            {count > 0 ? (
              <span className="row">
                {mentioned[c.id] ? (
                  <span
                    className="badge badge-count"
                    role="img"
                    aria-label={t('nav.mentioned')}
                    title={t('nav.mentioned')}
                  >
                    @
                  </span>
                ) : null}
                <span className="badge badge-count" aria-label={t('nav.unreadCount', { count })}>
                  {count}
                </span>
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
                onClick={() =>
                  onModal({ kind: 'rename-channel', spaceId: guild.spaceId, channel: c })
                }
              >
                <Pencil size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t('channel.delete')}
                onClick={() =>
                  onModal({ kind: 'delete-channel', spaceId: guild.spaceId, channel: c })
                }
              >
                <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </>
          ) : null}
        </div>
        {participants.length > 0 ? (
          <div className="nav-sub">
            {participants.map((p) => (
              <span key={p.mdid}>{names(p.memberId)}</span>
            ))}
          </div>
        ) : null}
      </li>
    )
  }

  return (
    <aside
      className="sidebar"
      aria-label={t('nav.channelsOf', { name: guild.name ?? t('space.waitingName') })}
    >
      <div className="sidebar-header">
        <h2>{guild.name ?? t('space.waitingName')}</h2>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('server.settingsTitle')}
          title={t('server.settingsTitle')}
          onClick={() => onModal({ kind: 'server', spaceId: guild.spaceId })}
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
                onClick={() => onModal({ kind: 'create-channel', spaceId: guild.spaceId })}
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
  const spaces = useApp((s) => s.spaces)
  const route = useApp((s) => s.route)
  const unread = useApp((s) => s.unread)
  const dmName = useDmName()
  const isVerified = useVerified()
  const dms = Object.values(spaces)
    .filter((s) => s.kind === 'dm')
    .sort((a, b) => a.joinedAt - b.joinedAt)
  return (
    <aside className="sidebar" aria-label={t('nav.directMessages')}>
      <div className="sidebar-header">
        <h2>{t('nav.directMessages')}</h2>
      </div>
      <nav className="sidebar-body">
        <ul className="nav-list">
          {dms.length ? (
            dms.map((d) => {
              const count = d.channels.reduce((n, c) => n + (unread[c.id] ?? 0), 0)
              const peer = dmPeer(d)
              return (
                <li key={d.spaceId}>
                  <a
                    href={`#/dm/${d.spaceId}`}
                    className="nav-item"
                    aria-current={
                      route.name === 'dm' && route.spaceId === d.spaceId ? 'page' : undefined
                    }
                  >
                    <span className="label">
                      <Avatar name={dmName(d.spaceId)} small />
                      <span>{dmName(d.spaceId)}</span>
                    </span>
                    {count > 0 ? (
                      <span className="badge badge-count">{count}</span>
                    ) : peer && isVerified(d.spaceId, peer.memberId) ? (
                      <span className="sr-only">{t('safety.verified')}</span>
                    ) : null}
                  </a>
                </li>
              )
            })
          ) : (
            <li className="body-sm muted">{t('dm.none')}</li>
          )}
        </ul>
      </nav>
      <AccountBar />
    </aside>
  )
}

/**
 * Notifications are on by default, but browsers insist on asking, most of them only after a
 * click. So the first click in the app brings up their question, whatever it was meant for.
 */
function PushPrompt() {
  const engine = useEngine()
  const push = useApp((s) => s.push)
  const [open, setOpen] = useState(shouldAsk)

  useEffect(() => {
    if (push !== 'ask' || !open) return
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-push-prompt]')) return
      setOpen(false)
      void engine.push.enable()
    }
    document.addEventListener('click', onClick, { capture: true })
    return () => document.removeEventListener('click', onClick, { capture: true })
  }, [engine, push, open])

  if (!open || (push !== 'ask' && push !== 'install')) return null
  return (
    <div className="banner" role="status" data-push-prompt>
      <span>{t(push === 'ask' ? 'push.askIntro' : 'push.install')}</span>
      {push === 'ask' ? (
        <button
          type="button"
          className="btn btn-secondary btn-small"
          onClick={() => {
            setOpen(false)
            void engine.push.enable()
          }}
        >
          {t('push.allow')}
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-ghost btn-small"
        onClick={() => {
          markAsked()
          setOpen(false)
        }}
      >
        {t(push === 'ask' ? 'push.notNow' : 'common.dismiss')}
      </button>
    </div>
  )
}

function callHref(spaceId: string, channelId: string): string {
  const space = store.get().spaces[spaceId]
  if (!space) return '#/'
  return space.kind === 'dm' ? `#/dm/${spaceId}` : `#/g/${spaceId}/${channelId}`
}

export function Workspace() {
  const lang = useLang()
  const engine = useEngine()
  const route = useApp((s) => s.route)
  const spaces = useApp((s) => s.spaces)
  const online = useApp((s) => s.online)
  const notice = useApp((s) => s.notice)
  const [modal, setModal] = useState<Modal>(null)
  const [drawer, setDrawer] = useState(false)
  const call = useActiveCall()

  const space = route.name === 'guild' || route.name === 'dm' ? spaces[route.spaceId] : undefined
  const guild = route.name === 'guild' ? space : undefined
  const channel =
    route.name === 'guild' && guild
      ? (guild.channels.find((c) => c.id === route.channelId) ??
        guild.channels.find((c) => c.kind === 'text'))
      : route.name === 'dm' && space
        ? space.channels.find((c) => c.kind === 'text')
        : undefined
  const activeSpaceId = space?.spaceId ?? null
  const activeChannelId = channel?.id ?? null

  useEffect(() => {
    engine.setActiveChannel(activeSpaceId, activeChannelId)
    setDrawer(false)
  }, [engine, activeSpaceId, activeChannelId])

  useEffect(() => {
    if (route.name === 'guild' && guild && channel && route.channelId !== channel.id) {
      navigate({ name: 'guild', spaceId: guild.spaceId, channelId: channel.id })
    }
  }, [route, guild, channel])

  useEffect(() => void savePushTexts().catch(() => undefined), [lang])

  let content: React.ReactNode
  if (route.name === 'settings') content = <SettingsPage onMenu={() => setDrawer(true)} />
  else if (route.name === 'invite')
    content = <JoinInvite spaceId={route.spaceId} secret={route.secret} />
  else if (route.name === 'dm' && space && channel)
    content = (
      <ChannelView
        key={channel.id}
        space={space}
        channel={channel}
        onMenu={() => setDrawer(true)}
      />
    )
  else if (route.name === 'guild' && guild && channel)
    content =
      channel.kind === 'voice' ? (
        <CallView key={channel.id} space={guild} channel={channel} onMenu={() => setDrawer(true)} />
      ) : (
        <ChannelView
          key={channel.id}
          space={guild}
          channel={channel}
          onMenu={() => setDrawer(true)}
        />
      )
  else if ((route.name === 'guild' || route.name === 'dm') && !channel)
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
        {notice ? (
          <div className="banner" role="status">
            <span>{t(notice as MessageKey)}</span>
            {notice === 'notice.noPrf' || notice === 'notice.unlockLost' ? (
              <a className="btn btn-secondary btn-small" href="#/settings">
                {t('recovery.create')}
              </a>
            ) : null}
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => store.set({ notice: null })}
            >
              {t('common.dismiss')}
            </button>
          </div>
        ) : null}
        {route.name !== 'invite' ? <PushPrompt /> : null}
        {!online ? (
          <div className="banner banner-error" role="status">
            {t('connection.offline')}
          </div>
        ) : null}
        {call && call.channelId !== activeChannelId ? (
          <div className="banner" role="status">
            <span>{t('call.ongoing')}</span>
            <a
              className="btn btn-secondary btn-small"
              href={callHref(call.spaceId, call.channelId)}
            >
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
        <ServerDialog spaceId={modal.spaceId} onClose={() => setModal(null)} />
      ) : null}
      {modal?.kind === 'create-channel' ? (
        <ChannelDialog spaceId={modal.spaceId} onClose={() => setModal(null)} />
      ) : null}
      {modal?.kind === 'rename-channel' ? (
        <ChannelDialog
          spaceId={modal.spaceId}
          channel={modal.channel}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal?.kind === 'delete-channel' ? (
        <ConfirmDialog
          title={t('channel.deleteTitle', { name: modal.channel.name ?? '…' })}
          body={t('channel.deleteBody')}
          confirmLabel={t('channel.delete')}
          danger
          onClose={() => setModal(null)}
          onConfirm={async () => {
            await engine.space(modal.spaceId)?.deleteChannel(modal.channel.id)
            navigate({ name: 'guild', spaceId: modal.spaceId, channelId: null })
          }}
        />
      ) : null}
    </div>
  )
}
