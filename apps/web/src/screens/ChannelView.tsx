import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Check, Menu, UserPlus, Users } from 'lucide-react'
import { type ChannelInfo, type GuildSnapshot, MAX_TEXT_LENGTH } from '@exedra/protocol'
import { Avatar } from '../components/Avatar.tsx'
import { type MessageKey, formatDay, formatTime, t } from '../i18n/index.ts'
import { errorKey, useEngine, useNames } from '../lib/hooks.ts'
import { type ChatMessage, useApp } from '../lib/store.ts'
import { InviteDialog, SafetyCodeDialog } from './Dialogs.tsx'
import { MemberPanel } from './MemberPanel.tsx'

const EMPTY: ChatMessage[] = []

function MessageItem({
  message,
  own,
  name,
  onEdit,
  onDelete,
}: {
  message: ChatMessage
  own: boolean
  name: string
  onEdit: () => void
  onDelete: () => void
}) {
  return (
    <article className={`msg${own ? ' own' : ''}`} aria-label={t('message.from', { name })}>
      <Avatar name={name} self={own} />
      <div className="msg-body">
        <div className="msg-meta">
          <span className="name">{name}</span>
          <time dateTime={new Date(message.ts).toISOString()}>{formatTime(message.ts)}</time>
          {message.edited ? <span className="label-md muted">{t('message.edited')}</span> : null}
          {own && !message.undecryptable ? (
            <span className="msg-actions">
              <button type="button" className="btn btn-ghost btn-small" onClick={onEdit}>
                {t('message.edit')}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-small error-text"
                onClick={onDelete}
              >
                {t('message.delete')}
              </button>
            </span>
          ) : null}
        </div>
        {message.undecryptable ? (
          <p className="msg-text undecryptable">{t('message.undecryptable')}</p>
        ) : (
          <p className="msg-text">{message.body}</p>
        )}
      </div>
    </article>
  )
}

export function ChannelView({
  channelId,
  guild,
  channel,
  onMenu,
}: {
  channelId: string
  guild?: GuildSnapshot
  channel?: ChannelInfo
  onMenu: () => void
}) {
  const engine = useEngine()
  const names = useNames()
  const me = useApp((s) => s.me)!
  const messages = useApp((s) => s.messages[channelId] ?? EMPTY)
  const status = useApp((s) => s.status[channelId])
  const verified = useApp((s) => s.verified)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<ChatMessage | null>(null)
  const [error, setError] = useState<MessageKey | null>(null)
  const [showMembers, setShowMembers] = useState(
    () => window.matchMedia('(min-width: 1100px)').matches,
  )
  const [inviteOpen, setInviteOpen] = useState(false)
  const [safetyOpen, setSafetyOpen] = useState(false)
  const timeline = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)

  const dm = !guild ? me.dms.find((d) => d.channelId === channelId) : undefined
  const title = guild && channel ? `# ${channel.name}` : (dm?.peerName ?? '')
  const target = guild && channel ? `#${channel.name}` : (dm?.peerName ?? '')
  const canManage = guild && (guild.myRole === 'owner' || guild.myRole === 'admin')
  const ready = status === 'ready' || engine.hasGroup(channelId)

  useLayoutEffect(() => {
    const el = timeline.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length])

  useEffect(() => {
    input.current?.focus()
  }, [channelId])

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    const body = draft.trim()
    if (!body) return
    setError(null)
    const before = draft
    setDraft('')
    try {
      if (editing) {
        await engine.editText(channelId, editing, body)
        setEditing(null)
      } else {
        await engine.sendText(channelId, body)
      }
    } catch (err) {
      setDraft(before)
      setError(
        err instanceof Error && err.message === 'not_ready' ? 'channel.notReady' : errorKey(err),
      )
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void submit()
    } else if (e.key === 'Escape' && editing) {
      setEditing(null)
      setDraft('')
    }
  }

  let lastDay = ''
  return (
    <>
      <header className="main-header">
        <div className="row titles">
          <button
            type="button"
            className="icon-btn mobile-only"
            aria-label={t('nav.openMenu')}
            onClick={onMenu}
          >
            <Menu size={20} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <div className="titles">
            <h1 className="headline-md">{title}</h1>
            {dm ? (
              <p className="body-sm muted">
                {verified[dm.peerId] ? t('safety.verified') : t('dm.subtitle')}
              </p>
            ) : null}
          </div>
        </div>
        <div className="actions">
          {dm ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setSafetyOpen(true)}
            >
              {verified[dm.peerId] ? (
                <Check size={14} strokeWidth={1.5} aria-hidden="true" />
              ) : null}
              {t('safety.check')}
            </button>
          ) : null}
          {canManage ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setInviteOpen(true)}
            >
              <UserPlus size={14} strokeWidth={1.5} aria-hidden="true" />
              {t('invite.button')}
            </button>
          ) : null}
          {guild ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              aria-pressed={showMembers}
              onClick={() => setShowMembers((v) => !v)}
            >
              <Users size={14} strokeWidth={1.5} aria-hidden="true" />
              {t('members.toggle', { count: guild.members.length })}
            </button>
          ) : null}
        </div>
      </header>
      <span className="sr-only" aria-live="polite">
        {status === 'syncing' ? t('channel.syncing') : ''}
      </span>
      <div className="call-stage">
        <div className="call" aria-label={t('channel.history')}>
          <div className="timeline" ref={timeline}>
            <div className="timeline-inner">
              {messages.length === 0 ? (
                <div className="empty">
                  <h2 className="title-lg">
                    {guild && channel
                      ? t('channel.welcome', { name: channel.name })
                      : t('dm.welcome', { name: dm?.peerName ?? '' })}
                  </h2>
                  <p className="body-sm muted">
                    {status === 'waiting'
                      ? t('channel.waiting')
                      : status === 'syncing'
                        ? t('channel.decrypting')
                        : t('channel.emptyHint')}
                  </p>
                </div>
              ) : (
                messages.map((m) => {
                  const day = formatDay(m.ts)
                  const sep = day !== lastDay
                  lastDay = day
                  return (
                    <div key={m.seq} className="stack">
                      {sep ? <div className="day-sep">{day}</div> : null}
                      <MessageItem
                        message={m}
                        own={m.senderUserId === me.userId}
                        name={names(m.senderUserId)}
                        onEdit={() => {
                          setEditing(m)
                          setDraft(m.body)
                          input.current?.focus()
                        }}
                        onDelete={() =>
                          void engine
                            .deleteMessage(channelId, m)
                            .catch((err: unknown) => setError(errorKey(err)))
                        }
                      />
                    </div>
                  )
                })
              )}
            </div>
          </div>
          <div className="composer-wrap">
            <form className="composer" onSubmit={submit}>
              <label className="sr-only" htmlFor={`composer-${channelId}`}>
                {t('composer.label', { target })}
              </label>
              <textarea
                id={`composer-${channelId}`}
                ref={input}
                rows={1}
                value={draft}
                maxLength={MAX_TEXT_LENGTH}
                placeholder={ready ? t('composer.placeholder', { target }) : t('channel.waiting')}
                disabled={!ready}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onKeyDown}
              />
              <button type="submit" className="btn btn-primary" disabled={!ready || !draft.trim()}>
                {editing ? t('common.save') : t('composer.send')}
              </button>
            </form>
            {editing ? (
              <p className="composer-note">
                {t('composer.editing')}{' '}
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => {
                    setEditing(null)
                    setDraft('')
                  }}
                >
                  {t('common.cancel')}
                </button>
              </p>
            ) : null}
            {error ? (
              <p className="composer-note error-text" role="alert">
                {t(error)}
              </p>
            ) : null}
          </div>
        </div>
        {guild && showMembers ? (
          <MemberPanel guild={guild} channelId={channelId} onClose={() => setShowMembers(false)} />
        ) : null}
      </div>
      {inviteOpen && guild ? (
        <InviteDialog guildId={guild.id} onClose={() => setInviteOpen(false)} />
      ) : null}
      {safetyOpen && dm ? (
        <SafetyCodeDialog
          peerId={dm.peerId}
          peerName={dm.peerName}
          channelId={channelId}
          onClose={() => setSafetyOpen(false)}
        />
      ) : null}
    </>
  )
}
