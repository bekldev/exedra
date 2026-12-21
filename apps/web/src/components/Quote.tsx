import { useEffect } from 'react'
import { CornerUpLeft } from 'lucide-react'
import { t } from '../i18n/index.ts'
import { decodeMentions } from '../lib/mentions.ts'
import { useEngine } from '../lib/hooks.ts'
import { type ChatMessage, type MessageRef, useApp } from '../lib/store.ts'

const EXCERPT_LENGTH = 200

/** The start of a message on one line. */
export function excerpt(message: ChatMessage, nameOf: (memberId: string) => string): string {
  if (message.pending) return t('message.pending')
  if (message.undecryptable) return t('message.undecryptable')
  const text = decodeMentions(message.body, message.mentions, nameOf).replace(/\s+/g, ' ').trim()
  if (!text) return message.files.map((f) => f.name).join(', ')
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH)}…` : text
}

/** The answered message, or null if it was deleted. Undefined while it is not loaded. */
export function useQuoted(
  spaceId: string,
  channelId: string,
  reply: MessageRef | null,
): ChatMessage | null | undefined {
  const engine = useEngine()
  const seq = reply?.seq ?? 0
  const inHistory = useApp((s) =>
    seq ? s.messages[channelId]?.find((m) => m.seq === seq) : undefined,
  )
  const quoted = useApp((s) => s.quoted[channelId]?.[seq])
  const found = inHistory ?? quoted
  const missing = reply !== null && found === undefined

  useEffect(() => {
    if (missing) void engine.loadQuoted(spaceId, channelId, reply).catch(() => undefined)
    // The number stands for the reference, which never changes for a message.
  }, [engine, spaceId, channelId, missing, seq])

  // The id is part of what the author signed; the server only assigns the number.
  return found && found.msgId !== reply?.msgId ? null : found
}

/** Shows which message an answer belongs to, and leads there. */
export function Quote({
  original,
  nameOf,
  onOpen,
}: {
  original: ChatMessage | null | undefined
  nameOf: (memberId: string) => string
  onOpen: () => void
}) {
  const icon = <CornerUpLeft size={14} strokeWidth={1.5} aria-hidden="true" />
  if (!original) {
    return (
      <p className="quote muted">
        {icon}
        <span className="quote-text">
          {original === null ? t('reply.deleted') : t('common.loading')}
        </span>
      </p>
    )
  }
  const name = nameOf(original.memberId)
  return (
    <button
      type="button"
      className="quote"
      aria-label={t('reply.open', { name, text: excerpt(original, nameOf) })}
      onClick={onOpen}
    >
      {icon}
      <span className="quote-name">{name}</span>
      <span className="quote-text">{excerpt(original, nameOf)}</span>
    </button>
  )
}
