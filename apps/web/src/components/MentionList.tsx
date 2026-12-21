import { t } from '../i18n/index.ts'
import type { MentionTarget } from '../lib/mentions.ts'
import { Avatar } from './Avatar.tsx'

export const optionId = (listId: string, index: number) => `${listId}-${index}`

/** Suggestions while someone types a mention. The keyboard focus stays in the text field. */
export function MentionList({
  id,
  people,
  chosen,
  onPick,
}: {
  id: string
  people: MentionTarget[]
  chosen: number
  onPick: (person: MentionTarget) => void
}) {
  return (
    <ul id={id} className="mention-list" role="listbox" aria-label={t('mention.list')}>
      {people.map((person, i) => (
        <li
          key={person.memberId}
          id={optionId(id, i)}
          role="option"
          aria-selected={i === chosen}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => onPick(person)}
        >
          <Avatar name={person.label} />
          <span>{person.label}</span>
        </li>
      ))}
    </ul>
  )
}
