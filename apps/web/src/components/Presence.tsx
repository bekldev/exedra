import { t } from '../i18n/index.ts'

export type PresenceState = 'online' | 'away' | 'offline'

const LABEL = {
  online: 'presence.online',
  away: 'presence.away',
  offline: 'presence.offline',
} as const

/** A dot for whether someone uses the app right now, has it open, or neither. */
export function PresenceDot({ state }: { state: PresenceState }) {
  return (
    <span
      className={`dot is-${state}`}
      role="img"
      aria-label={t(LABEL[state])}
      title={t(LABEL[state])}
    />
  )
}

export function presenceLabel(state: PresenceState): string {
  return t(LABEL[state])
}

/** Who is typing, in a few words. */
export function typingText(names: string[]): string {
  if (names.length === 1) return t('typing.one', { name: names[0]! })
  if (names.length === 2) return t('typing.two', { first: names[0]!, second: names[1]! })
  return t('typing.many')
}
