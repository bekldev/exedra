import { type FormEvent, useState } from 'react'
import { Emoji, LIMITS } from '@exedra/protocol'
import { t } from '../i18n/index.ts'
import type { Reaction } from '../lib/store.ts'
import { Dialog } from './Dialog.tsx'

const EMOJIS = [
  ...['👍', '👎', '❤️', '😂', '😮', '😢', '🎉', '🙏'],
  ...['😀', '😊', '😉', '😍', '😘', '😎', '🤔', '🙄'],
  ...['😅', '🤣', '😭', '😡', '😱', '😴', '🤯', '🥳'],
  ...['👏', '🙌', '💪', '👋', '🤝', '👌', '✌️', '🤞'],
  ...['💯', '🔥', '✨', '⭐', '✅', '❌', '❓', '❗'],
  ...['👀', '💡', '🚀', '🏆', '☕', '🍕', '🍻', '🎂'],
]

/** Lets the person pick an emoji, or type any other one. */
export function EmojiPicker({
  mine,
  onPick,
  onClose,
}: {
  /** What the person already reacted with. */
  mine: string[]
  onPick: (emoji: string) => void
  onClose: () => void
}) {
  const [other, setOther] = useState('')
  const [invalid, setInvalid] = useState(false)
  const full = mine.length >= LIMITS.emojisPerReaction

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const parsed = Emoji.safeParse(other.trim())
    if (parsed.success) onPick(parsed.data)
    else setInvalid(true)
  }

  return (
    <Dialog title={t('reaction.title')} onClose={onClose}>
      <div className="emoji-grid">
        {EMOJIS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className="emoji-btn emoji"
            aria-pressed={mine.includes(emoji)}
            disabled={full && !mine.includes(emoji)}
            onClick={() => onPick(emoji)}
          >
            {emoji}
          </button>
        ))}
      </div>
      <form className="field" onSubmit={submit}>
        <label htmlFor="other-emoji">{t('reaction.other')}</label>
        <div className="row">
          <input
            id="other-emoji"
            className="input"
            value={other}
            maxLength={40}
            autoComplete="off"
            aria-invalid={invalid}
            aria-describedby="other-emoji-hint"
            onChange={(e) => {
              setOther(e.target.value)
              setInvalid(false)
            }}
          />
          <button
            type="submit"
            className="btn btn-secondary"
            disabled={!other.trim() || (full && !mine.includes(other.trim()))}
          >
            {t('reaction.add')}
          </button>
        </div>
        <p id="other-emoji-hint" className={invalid ? 'body-sm error-text' : 'hint'} role="status">
          {full
            ? t('reaction.limit', { count: LIMITS.emojisPerReaction })
            : invalid
              ? t('reaction.invalid')
              : t('reaction.otherHint')}
        </p>
      </form>
    </Dialog>
  )
}

/** The reactions below a message. A click joins in or takes the own reaction back. */
export function Reactions({
  reactions,
  me,
  nameOf,
  onToggle,
}: {
  reactions: Reaction[]
  me: string
  nameOf: (memberId: string) => string
  onToggle: (emoji: string) => void
}) {
  const byEmoji = new Map<string, string[]>()
  for (const { memberId, emojis } of reactions) {
    for (const emoji of emojis) byEmoji.set(emoji, [...(byEmoji.get(emoji) ?? []), memberId])
  }
  if (byEmoji.size === 0) return null
  return (
    <ul className="reactions" aria-label={t('reaction.list')}>
      {[...byEmoji].map(([emoji, members]) => {
        const names = members.map(nameOf).join(', ')
        return (
          <li key={emoji}>
            <button
              type="button"
              className="reaction"
              aria-pressed={members.includes(me)}
              aria-label={t('reaction.by', { emoji, names })}
              title={names}
              onClick={() => onToggle(emoji)}
            >
              <span className="emoji" aria-hidden="true">
                {emoji}
              </span>{' '}
              {members.length}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
