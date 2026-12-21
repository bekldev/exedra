import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  Bell,
  BellOff,
  Check,
  CornerUpLeft,
  Menu,
  Paperclip,
  Search,
  ShieldAlert,
  SmilePlus,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import { LIMITS, MAX_TEXT_LENGTH } from '@exedra/protocol'
import { Attachments, ChosenFiles } from '../components/Attachments.tsx'
import { Avatar } from '../components/Avatar.tsx'
import { MentionList, optionId } from '../components/MentionList.tsx'
import { MessageText } from '../components/MessageText.tsx'
import { Quote, excerpt, useQuoted } from '../components/Quote.tsx'
import { EmojiPicker, Reactions } from '../components/Reactions.tsx'
import { type MessageKey, formatBytes, formatDay, formatTime, t } from '../i18n/index.ts'
import { FileError } from '../lib/attachments.ts'
import { inCodeBlock, toggleMarker } from '../lib/format.ts'
import {
  type MentionTarget,
  decodeMentions,
  encodeMentions,
  mentionQuery,
  mentionTargets,
  suggestMentions,
} from '../lib/mentions.ts'
import { PresenceDot, presenceLabel, typingText } from '../components/Presence.tsx'
import {
  dmPeer,
  errorKey,
  useDmName,
  useEngine,
  useNames,
  usePresence,
  useVerified,
} from '../lib/hooks.ts'
import {
  type ChannelView as ChannelInfo,
  type ChatMessage,
  type MessageDraft,
  type MessageRef,
  type SpaceView,
  store,
  useApp,
} from '../lib/store.ts'
import { InviteDialog, SafetyCodeDialog } from './Dialogs.tsx'
import { MemberPanel } from './MemberPanel.tsx'
import { SearchPanel } from './SearchPanel.tsx'

const EMPTY: ChatMessage[] = []

const elementId = (channelId: string, seq: number) => `msg-${channelId}-${seq}`

function MessageItem({
  message,
  spaceId,
  channelId,
  me,
  canDelete,
  nameOf,
  onReply,
  onReact,
  onToggleReaction,
  onOpenQuote,
  onEdit,
  onDelete,
}: {
  message: ChatMessage
  spaceId: string
  channelId: string
  /** The person's own member id. */
  me: string
  canDelete: boolean
  nameOf: (memberId: string) => string
  onReply: () => void
  onReact: () => void
  onToggleReaction: (emoji: string) => void
  onOpenQuote: (reply: MessageRef) => void
  onEdit: () => void
  onDelete: () => void
}) {
  const readable = !message.undecryptable && !message.pending
  const own = message.memberId === me
  const name = nameOf(message.memberId)
  const original = useQuoted(spaceId, channelId, message.reply)
  const forMe = !own && (message.mentions.includes(me) || original?.memberId === me)
  return (
    <article
      id={elementId(channelId, message.seq)}
      tabIndex={-1}
      className={`msg${own ? ' own' : ''}${forMe ? ' for-me' : ''}`}
      aria-label={t('message.from', { name })}
    >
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
          {readable || canDelete ? (
            <span className="msg-actions">
              {readable ? (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t('message.react')}
                    title={t('message.react')}
                    onClick={onReact}
                  >
                    <SmilePlus size={16} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t('message.reply')}
                    title={t('message.reply')}
                    onClick={onReply}
                  >
                    <CornerUpLeft size={16} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </>
              ) : null}
              {own && readable ? (
                <button type="button" className="btn btn-ghost btn-small" onClick={onEdit}>
                  {t('message.edit')}
                </button>
              ) : null}
              {canDelete ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-small error-text"
                  onClick={onDelete}
                >
                  {t('message.delete')}
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
        {message.pending ? (
          <p className="msg-text undecryptable">{t('message.pending')}</p>
        ) : message.undecryptable ? (
          <p className="msg-text undecryptable">{t('message.undecryptable')}</p>
        ) : (
          <>
            {message.reply ? (
              <Quote
                original={original}
                nameOf={nameOf}
                onOpen={() => message.reply && onOpenQuote(message.reply)}
              />
            ) : null}
            {message.body ? (
              <MessageText
                body={message.body}
                mentions={message.mentions}
                me={me}
                nameOf={nameOf}
              />
            ) : null}
            {message.files.length > 0 ? (
              <Attachments spaceId={spaceId} channelId={channelId} files={message.files} />
            ) : null}
            <Reactions
              reactions={message.reactions}
              me={me}
              nameOf={nameOf}
              onToggle={onToggleReaction}
            />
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
  const presence = usePresence(spaceId)
  const typers = useApp((s) => s.typing[channelId])
  const typing = Object.keys(typers ?? {}).map(names)
  const messages = useApp((s) => s.messages[channelId] ?? EMPTY)
  const more = useApp((s) => s.more[channelId] ?? false)
  const status = useApp((s) => s.status[spaceId])
  /** The loaded history ends before the newest message. */
  const detached = useApp((s) => s.detached[channelId] ?? false)
  const jump = useApp((s) => (s.jump?.channelId === channelId ? s.jump : null))
  const searching = useApp((s) => s.search?.spaceId === spaceId)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [loadingNewer, setLoadingNewer] = useState(false)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<ChatMessage | null>(null)
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null)
  /** The message the emoji picker is open for. */
  const [reactTo, setReactTo] = useState<number | null>(null)
  const [caret, setCaret] = useState(0)
  /** Where the mention starts whose suggestions were closed with Escape. */
  const [dismissed, setDismissed] = useState<number | null>(null)
  const [choice, setChoice] = useState(0)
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
  const atEnd = useRef(true)
  /** On the way to an answered message, whose history may still have to load. */
  const jumping = useRef(false)
  /** Newer messages are being added below the ones that are read right now. */
  const continuing = useRef(false)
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
  const present = space.members.filter((m) => !m.left).length
  const canManage = space.myRole === 'owner' || space.myRole === 'admin'
  const ready = status === 'ready'
  const muted = space.muted.includes('') || space.muted.includes(channelId)
  const me = space.myMemberId
  const targets = mentionTargets(space.members)
  const typed = mentionQuery(draft, caret)
  const suggestions =
    typed && typed.start !== dismissed
      ? suggestMentions(
          typed.query,
          targets.filter(
            ({ memberId }) =>
              memberId !== me && !space.members.find((m) => m.memberId === memberId)?.left,
          ),
        )
      : []
  const chosen = Math.min(choice, suggestions.length - 1)
  const listId = `mentions-${channelId}`
  const reacting = messages.find((m) => m.seq === reactTo)
  const newest = messages.length ? messages[messages.length - 1]!.seq : 0

  useLayoutEffect(() => {
    const el = timeline.current
    if (el && !jumping.current && !continuing.current) el.scrollTop = el.scrollHeight
  }, [newest])

  // Whoever reads the newest messages keeps seeing them when a reaction or the composer grows.
  useEffect(() => {
    const el = timeline.current
    if (!el) return
    const measure = () => `${el.scrollHeight}:${el.clientHeight}`
    let size = measure()
    const onScroll = () => {
      // Browsers also move the content when its size changes; that is not the person scrolling.
      if (jumping.current || measure() !== size) return
      atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    }
    const observer = new ResizeObserver(() => {
      size = measure()
      const { detached: gaps } = store.get()
      if (atEnd.current && !jumping.current && !gaps[channelId]) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', onScroll)
    }
  }, [channelId])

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

  const loadNewer = async () => {
    continuing.current = true
    atEnd.current = false
    setLoadingNewer(true)
    try {
      await engine.loadNewer(spaceId, channelId)
    } catch (err) {
      setError(errorKey(err))
    } finally {
      setLoadingNewer(false)
      requestAnimationFrame(() => {
        continuing.current = false
      })
    }
  }

  const toNewest = async () => {
    atEnd.current = true
    try {
      await engine.loadLatest(spaceId, channelId)
    } catch (err) {
      setError(errorKey(err))
    }
  }

  useEffect(() => {
    input.current?.focus()
  }, [channelId])

  // A quote or a search result leads to a message, whose surroundings may have to load first.
  useEffect(() => {
    if (!jump) return
    let replaced = false
    const target = jump
    jumping.current = true
    setErrorText(null)
    const arrive = (error: MessageKey | null) => {
      if (replaced) return
      jumping.current = false
      if (store.get().jump === target) store.set({ jump: null })
      const el = document.getElementById(elementId(channelId, target.seq))
      if (error || !el) return setErrorText(t(error ?? 'message.gone'))
      atEnd.current = false
      el.scrollIntoView({ block: 'center' })
      el.focus({ preventScroll: true })
    }
    engine.loadAround(spaceId, channelId, target.seq).then(
      () => requestAnimationFrame(() => arrive(null)),
      (err: unknown) => arrive(errorKey(err)),
    )
    return () => {
      replaced = true
    }
  }, [engine, spaceId, channelId, jump])

  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
    }
  }, [])

  const closePicker = useCallback(() => setReactTo(null), [])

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

  /** Replaces a part of the draft. Unlike setting the value, this keeps the undo history. */
  const replaceText = (el: HTMLTextAreaElement, start: number, end: number, insert: string) => {
    el.focus()
    el.setSelectionRange(start, end)
    if (insert) document.execCommand('insertText', false, insert)
    else document.execCommand('delete')
  }

  const insertMention = ({ label }: MentionTarget) => {
    if (typed && input.current) replaceText(input.current, typed.start, caret, `@${label} `)
  }

  const stopEditing = () => {
    setEditing(null)
    setDraft('')
  }

  const toggleReaction = async (message: ChatMessage, emoji: string) => {
    setReactTo(null)
    setError(null)
    try {
      await engine.toggleReaction(spaceId, channelId, message, emoji)
    } catch (err) {
      setError(errorKey(err))
    }
  }

  const sendFiles = async (text: MessageDraft) => {
    const abort = new AbortController()
    sending.current = abort
    setProgress(0)
    try {
      await engine.sendMessage(spaceId, channelId, text, files, setProgress, abort.signal)
      setDraft('')
      setFiles([])
      setReplyTo(null)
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
    const { body, mentions } = encodeMentions(draft.trim(), targets)
    if (progress !== null || (!body && files.length === 0 && !editing?.files.length)) return
    setError(null)
    const reply = editing ? editing.reply : replyTo && { seq: replyTo.seq, msgId: replyTo.msgId }
    const text: MessageDraft = { body, reply, mentions }
    if (files.length > 0 && !editing) return sendFiles(text)
    const before = draft
    setDraft('')
    engine.stoppedTyping(channelId)
    try {
      if (editing) {
        await engine.editText(spaceId, channelId, editing, text)
        setEditing(null)
      } else {
        await engine.sendMessage(spaceId, channelId, text)
        // Another answer may have been started in the meantime.
        setReplyTo((current) => (current === replyTo ? null : current))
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
    if (suggestions.length > 0 && !e.nativeEvent.isComposing) {
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
      if (step !== 0) {
        e.preventDefault()
        setChoice((chosen + step + suggestions.length) % suggestions.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault()
        insertMention(suggestions[chosen]!)
        return
      }
      if (e.key === 'Escape') {
        setDismissed(typed?.start ?? null)
        return
      }
    }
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
      replaceText(el, change.start, change.end, change.insert)
      el.setSelectionRange(...change.select)
    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      // Inside an open code block, Enter starts a new line.
      if (inCodeBlock(el.value.slice(0, el.selectionStart))) return
      e.preventDefault()
      void submit()
    } else if (e.key === 'Escape') {
      if (editing) stopEditing()
      else setReplyTo(null)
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
              <p className="body-sm muted presence">
                {presence && peer ? (
                  <>
                    <PresenceDot state={presence(peer.memberId)} />
                    <span>{presenceLabel(presence(peer.memberId))} ·</span>
                  </>
                ) : null}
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
            aria-label={t('search.open')}
            title={t('search.open')}
            aria-pressed={searching}
            onClick={() =>
              store.set({
                search: searching ? null : { spaceId, query: '', scope: 'channel', author: null },
              })
            }
          >
            <Search size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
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
              aria-label={t('invite.button')}
              onClick={() => setInviteOpen(true)}
            >
              <UserPlus size={14} strokeWidth={1.5} aria-hidden="true" />
              <span className="wide-only">{t('invite.button')}</span>
            </button>
          ) : null}
          {guild ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              aria-label={t('members.toggle', { count: present })}
              aria-pressed={showMembers && !searching}
              onClick={() => {
                store.set({ search: null })
                setShowMembers(searching || !showMembers)
              }}
            >
              <Users size={14} strokeWidth={1.5} aria-hidden="true" />
              <span className="wide-only">{t('members.toggle', { count: present })}</span>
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
                        me={me}
                        canDelete={m.memberId === me || canManage}
                        nameOf={names}
                        onReply={() => {
                          if (editing) stopEditing()
                          setReplyTo(m)
                          input.current?.focus()
                        }}
                        onReact={() => setReactTo(m.seq)}
                        onToggleReaction={(emoji) => void toggleReaction(m, emoji)}
                        onOpenQuote={({ seq }) => store.set({ jump: { channelId, seq } })}
                        onEdit={() => {
                          setEditing(m)
                          setReplyTo(null)
                          setDraft(
                            decodeMentions(
                              m.body,
                              m.mentions,
                              (id) => targets.find((x) => x.memberId === id)?.label ?? names(id),
                            ),
                          )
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
              {detached ? (
                <div className="row" style={{ justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-small"
                    onClick={() => void loadNewer()}
                    disabled={loadingNewer}
                  >
                    {loadingNewer ? t('common.loading') : t('channel.loadNewer')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => void toNewest()}
                  >
                    {t('channel.toNewest')}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
          <div className="composer-wrap">
            {replyTo ? (
              <div className="replying">
                <span className="quote-name">
                  {t('reply.to', { name: names(replyTo.memberId) })}
                </span>
                <span className="quote-text">{excerpt(replyTo, names)}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t('reply.cancel')}
                  title={t('reply.cancel')}
                  disabled={progress !== null}
                  onClick={() => setReplyTo(null)}
                >
                  <X size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            ) : null}
            {suggestions.length > 0 ? (
              <MentionList
                id={listId}
                people={suggestions}
                chosen={chosen}
                onPick={insertMention}
              />
            ) : null}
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
                aria-autocomplete="list"
                aria-controls={suggestions.length > 0 ? listId : undefined}
                aria-activedescendant={
                  suggestions.length > 0 ? optionId(listId, chosen) : undefined
                }
                onPaste={onPaste}
                onChange={(e) => {
                  setDraft(e.target.value)
                  setCaret(e.target.selectionStart)
                  setChoice(0)
                  if (!mentionQuery(e.target.value, e.target.selectionStart)) setDismissed(null)
                  if (!e.target.value.trim()) engine.stoppedTyping(channelId)
                  else if (!editing) engine.typing(spaceId, channelId)
                }}
                onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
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
                <button type="button" className="btn btn-ghost btn-small" onClick={stopEditing}>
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
            {typing.length > 0 && !editing && progress === null && !error ? (
              <p className="composer-note typing-note">{typingText(typing)}</p>
            ) : !editing && progress === null && !error ? (
              <p className="composer-note format-hint" id={`format-${channelId}`}>
                <strong>**{t('format.bold')}**</strong> <em>*{t('format.italic')}*</em>{' '}
                <code>`{t('format.code')}`</code> <code>```{t('format.block')}```</code>
              </p>
            ) : null}
          </div>
        </div>
        {searching ? (
          <SearchPanel space={space} channel={channel} />
        ) : guild && showMembers ? (
          <MemberPanel space={guild} onClose={() => setShowMembers(false)} />
        ) : null}
      </div>
      {reacting ? (
        <EmojiPicker
          mine={reacting.reactions.find((r) => r.memberId === me)?.emojis ?? []}
          onPick={(emoji) => void toggleReaction(reacting, emoji)}
          onClose={closePicker}
        />
      ) : null}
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
