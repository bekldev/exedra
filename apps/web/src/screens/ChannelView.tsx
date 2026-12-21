import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Bell, BellOff, Check, Menu, Paperclip, ShieldAlert, UserPlus, Users } from 'lucide-react'
import { LIMITS, MAX_TEXT_LENGTH } from '@exedra/protocol'
import { Attachments, ChosenFiles } from '../components/Attachments.tsx'
import { Avatar } from '../components/Avatar.tsx'
import { MessageText } from '../components/MessageText.tsx'
import { type MessageKey, formatBytes, formatDay, formatTime, t } from '../i18n/index.ts'
import { FileError } from '../lib/attachments.ts'
import { inCodeBlock, toggleMarker } from '../lib/format.ts'
import { dmPeer, errorKey, useDmName, useEngine, useNames, useVerified } from '../lib/hooks.ts'
import {
  type ChannelView as ChannelInfo,
  type ChatMessage,
  type SpaceView,
  store,
  useApp,
} from '../lib/store.ts'
import { InviteDialog, SafetyCodeDialog } from './Dialogs.tsx'
import { MemberPanel } from './MemberPanel.tsx'

const EMPTY: ChatMessage[] = []

function MessageItem({
  message,
  spaceId,
  channelId,
  own,
  canDelete,
  name,
  onEdit,
  onDelete,
}: {
  message: ChatMessage
  spaceId: string
  channelId: string
  own: boolean
  canDelete: boolean
  name: string
  onEdit: () => void
  onDelete: () => void
}) {
  const readable = !message.undecryptable && !message.pending
  return (
    <article className={`msg${own ? ' own' : ''}`} aria-label={t('message.from', { name })}>
      <Avatar name={name} self={own} />
      <div className="msg-body">
        <div className="msg-meta">
          <span className="name">{name}</span>
          <time dateTime={new Date(message.ts).toISOString()}>{formatTime(message.ts)}</time>
          {message.edited ? <span className="label-md muted">{t('message.edited')}</span> : null}
          {message.unverified && readable ? (
            <span className="label-md error-text" title={t('message.unverifiedHint')}>
              <ShieldAlert size={12} strokeWidth={1.5} aria-hidden="true" />{' '}
              {t('message.unverified')}
            </span>
          ) : null}
          {(own && readable) || canDelete ? (
            <span className="msg-actions">
              {own && readable ? (
                <button type="button" className="btn btn-ghost btn-small" onClick={onEdit}>
                  {t('message.edit')}
                </button>
              ) : null}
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
        {message.pending ? (
          <p className="msg-text undecryptable">{t('message.pending')}</p>
        ) : message.undecryptable ? (
          <p className="msg-text undecryptable">{t('message.undecryptable')}</p>
        ) : (
          <>
            {message.body ? <MessageText body={message.body} /> : null}
            {message.files.length > 0 ? (
              <Attachments spaceId={spaceId} channelId={channelId} files={message.files} />
            ) : null}
          </>
        )}
      </div>
    </article>
  )
}

export function ChannelView({
  space,
  channel,
  onMenu,
}: {
  space: SpaceView
  channel: ChannelInfo
  onMenu: () => void
}) {
  const engine = useEngine()
  const names = useNames()
  const dmName = useDmName()
  const isVerified = useVerified()
  const channelId = channel.id
  const spaceId = space.spaceId
  const messages = useApp((s) => s.messages[channelId] ?? EMPTY)
  const more = useApp((s) => s.more[channelId] ?? false)
  const status = useApp((s) => s.status[spaceId])
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<ChatMessage | null>(null)
  const [error, setErrorText] = useState<string | null>(null)
  const [files, setFiles] = useState<File[]>([])
  /** Share of the files that is already sent, while a message with files is on its way. */
  const [progress, setProgress] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [showMembers, setShowMembers] = useState(
    () => window.matchMedia('(min-width: 1100px)').matches,
  )
  const [inviteOpen, setInviteOpen] = useState(false)
  const [safetyOpen, setSafetyOpen] = useState(false)
  const timeline = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const sending = useRef<AbortController | null>(null)
  const shown = useRef(true)
  const setError = (key: MessageKey | null) => setErrorText(key && t(key))

  const guild = space.kind === 'guild' ? space : undefined
  const dm = space.kind === 'dm' ? space : undefined
  const peer = dm ? dmPeer(dm) : null
  const peerVerified = !!peer && isVerified(spaceId, peer.memberId)
  const channelName = channel.name ?? '…'
  const title = guild ? `# ${channelName}` : dmName(spaceId)
  const target = guild ? `#${channelName}` : dmName(spaceId)
  const canManage = space.myRole === 'owner' || space.myRole === 'admin'
  const ready = status === 'ready'
  const muted = space.muted.includes('') || space.muted.includes(channelId)
  const newest = messages.length ? messages[messages.length - 1]!.seq : 0

  useLayoutEffect(() => {
    const el = timeline.current
    if (el) el.scrollTop = el.scrollHeight
  }, [newest])

  const loadOlder = async () => {
    const el = timeline.current
    const fromBottom = el ? el.scrollHeight - el.scrollTop : 0
    setLoadingOlder(true)
    try {
      await engine.loadOlder(spaceId, channelId)
    } catch (err) {
      setError(errorKey(err))
    } finally {
      setLoadingOlder(false)
      requestAnimationFrame(() => {
        if (el) el.scrollTop = el.scrollHeight - fromBottom
      })
    }
  }

  useEffect(() => {
    input.current?.focus()
  }, [channelId])

  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
    }
  }, [])

  const canAttach = ready && !editing && progress === null

  const addFiles = (chosen: Iterable<File>) => {
    if (!canAttach) return
    const added = [...chosen]
    const tooLarge = added.find((f) => f.size > LIMITS.fileBytes)
    const next = [...files, ...added.filter((f) => f.size <= LIMITS.fileBytes)]
    setErrorText(
      tooLarge
        ? t('attachment.tooLarge', { name: tooLarge.name, size: formatBytes(LIMITS.fileBytes) })
        : next.length > LIMITS.filesPerMessage
          ? t('attachment.tooMany', { count: LIMITS.filesPerMessage })
          : null,
    )
    setFiles(next.slice(0, LIMITS.filesPerMessage))
    input.current?.focus()
  }

  const onPaste = (e: ClipboardEvent) => {
    // Text copied from office programs comes with a picture of itself; the text is meant.
    if (e.clipboardData.files.length === 0 || e.clipboardData.types.includes('text/plain')) return
    e.preventDefault()
    addFiles(e.clipboardData.files)
  }

  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files')

  const sendFiles = async (body: string) => {
    const abort = new AbortController()
    sending.current = abort
    setProgress(0)
    try {
      await engine.sendMessage(spaceId, channelId, body, files, setProgress, abort.signal)
      setDraft('')
      setFiles([])
    } catch (err) {
      if (abort.signal.aborted) return
      if (!shown.current) store.set({ notice: 'notice.sendFailed' })
      else if (err instanceof FileError) {
        setErrorText(
          t(err.problem === 'tooLarge' ? 'attachment.tooLarge' : 'attachment.unreadable', {
            name: err.fileName,
            size: formatBytes(LIMITS.fileBytes),
          }),
        )
      } else {
        const key = errorKey(err)
        setError(
          key === 'error.notReady'
            ? 'channel.notReady'
            : key === 'error.limitReached'
              ? 'error.fileLimit'
              : key,
        )
      }
    } finally {
      sending.current = null
      setProgress(null)
    }
  }

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    const body = draft.trim()
    if (progress !== null || (!body && files.length === 0 && !editing?.files.length)) return
    setError(null)
    if (files.length > 0 && !editing) return sendFiles(body)
    const before = draft
    setDraft('')
    try {
      if (editing) {
        await engine.editText(spaceId, channelId, editing, body)
        setEditing(null)
      } else {
        await engine.sendMessage(spaceId, channelId, body)
      }
    } catch (err) {
      setDraft(before)
      const key = errorKey(err)
      setError(key === 'error.notReady' ? 'channel.notReady' : key)
    }
  }

  const toggleMuted = async () => {
    try {
      if (!muted) await engine.setMuted(spaceId, channelId, true)
      // Whatever keeps this channel silent goes: its own mute and the one for the whole server.
      else
        for (const id of space.muted.filter((m) => m === '' || m === channelId))
          await engine.setMuted(spaceId, id, false)
    } catch (err) {
      setError(errorKey(err))
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    const key = e.key.toLowerCase()
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (key === 'b' || key === 'i')) {
      e.preventDefault()
      if (el.readOnly) return
      const change = toggleMarker(
        el.value,
        el.selectionStart,
        el.selectionEnd,
        key === 'b' ? '**' : '*',
      )
      if (el.value.length - (change.end - change.start) + change.insert.length > MAX_TEXT_LENGTH) {
        return
      }
      el.setSelectionRange(change.start, change.end)
      // Unlike setting the value, this keeps the browser's undo history.
      if (change.insert) document.execCommand('insertText', false, change.insert)
      else document.execCommand('delete')
      el.setSelectionRange(...change.select)
    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      // Inside an open code block, Enter starts a new line.
      if (inCodeBlock(el.value.slice(0, el.selectionStart))) return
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
                {peerVerified
                  ? t('safety.verified')
                  : peer
                    ? t('dm.subtitle')
                    : t('dm.pendingHint')}
              </p>
            ) : null}
          </div>
        </div>
        <div className="actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={t(muted ? 'push.unmute' : 'push.mute')}
            title={t(muted ? 'push.unmute' : 'push.mute')}
            onClick={() => void toggleMuted()}
          >
            {muted ? (
              <BellOff size={16} strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Bell size={16} strokeWidth={1.5} aria-hidden="true" />
            )}
          </button>
          {dm && peer ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setSafetyOpen(true)}
            >
              {peerVerified ? <Check size={14} strokeWidth={1.5} aria-hidden="true" /> : null}
              {t('safety.check')}
            </button>
          ) : null}
          {guild && canManage ? (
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
              {t('members.toggle', { count: guild.members.filter((m) => !m.left).length })}
            </button>
          ) : null}
        </div>
      </header>
      <span className="sr-only" aria-live="polite">
        {status === 'syncing' ? t('channel.syncing') : ''}
      </span>
      <div className="call-stage">
        <div
          className="call"
          aria-label={t('channel.history')}
          onDragOver={(e) => {
            if (!hasFiles(e)) return
            e.preventDefault()
            e.dataTransfer.dropEffect = canAttach ? 'copy' : 'none'
            setDragging(canAttach)
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
          }}
          onDrop={(e) => {
            if (!hasFiles(e)) return
            e.preventDefault()
            setDragging(false)
            addFiles(e.dataTransfer.files)
          }}
        >
          {dragging ? <div className="drop-hint">{t('attachment.dropHint')}</div> : null}
          <div className="timeline" ref={timeline}>
            <div className="timeline-inner">
              {more ? (
                <div className="row" style={{ justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-small"
                    onClick={() => void loadOlder()}
                    disabled={loadingOlder}
                  >
                    {loadingOlder ? t('common.loading') : t('channel.loadOlder')}
                  </button>
                </div>
              ) : null}
              {messages.length === 0 ? (
                <div className="empty">
                  <h2 className="title-lg">
                    {guild
                      ? t('channel.welcome', { name: channelName })
                      : t('dm.welcome', { name: dmName(spaceId) })}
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
                        spaceId={spaceId}
                        channelId={channelId}
                        own={m.memberId === space.myMemberId}
                        canDelete={m.memberId === space.myMemberId || canManage}
                        name={names(m.memberId)}
                        onEdit={() => {
                          setEditing(m)
                          setDraft(m.body)
                          setFiles([])
                          input.current?.focus()
                        }}
                        onDelete={() =>
                          void engine
                            .deleteMessage(spaceId, channelId, m)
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
            {files.length > 0 ? (
              <ChosenFiles
                files={files}
                disabled={progress !== null}
                onRemove={(file) => setFiles((list) => list.filter((f) => f !== file))}
              />
            ) : null}
            <form className="composer" onSubmit={submit}>
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  addFiles(e.target.files ?? [])
                  e.target.value = ''
                }}
              />
              <button
                type="button"
                className="icon-btn attach"
                aria-label={t('attachment.add')}
                title={t('attachment.add')}
                disabled={!canAttach}
                onClick={() => picker.current?.click()}
              >
                <Paperclip size={20} strokeWidth={1.5} aria-hidden="true" />
              </button>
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
                readOnly={progress !== null}
                onPaste={onPaste}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onKeyDown}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={
                  !ready ||
                  progress !== null ||
                  (!draft.trim() && files.length === 0 && !editing?.files.length)
                }
              >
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
            {progress !== null ? (
              <p className="composer-note" role="status">
                {t('attachment.sending', { percent: Math.floor(progress * 100) })}{' '}
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => sending.current?.abort()}
                >
                  {t('attachment.cancel')}
                </button>
              </p>
            ) : null}
            {error ? (
              <p className="composer-note error-text" role="alert">
                {error}
              </p>
            ) : null}
            {!editing && progress === null && !error ? (
              <p className="composer-note format-hint" id={`format-${channelId}`}>
                <strong>**{t('format.bold')}**</strong> <em>*{t('format.italic')}*</em>{' '}
                <code>`{t('format.code')}`</code> <code>```{t('format.block')}```</code>
              </p>
            ) : null}
          </div>
        </div>
        {guild && showMembers ? (
          <MemberPanel space={guild} onClose={() => setShowMembers(false)} />
        ) : null}
      </div>
      {inviteOpen && guild ? (
        <InviteDialog spaceId={guild.spaceId} onClose={() => setInviteOpen(false)} />
      ) : null}
      {safetyOpen && dm && peer ? (
        <SafetyCodeDialog
          spaceId={spaceId}
          memberId={peer.memberId}
          name={dmName(spaceId)}
          onClose={() => setSafetyOpen(false)}
        />
      ) : null}
    </>
  )
}
