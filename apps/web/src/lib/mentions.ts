import { LIMITS, MENTION_MARK } from '@exedra/protocol'
import { inCodeBlock } from './format.ts'

/*
 * While someone writes, a mention is plain text such as "@Ada Lovelace". It turns into a mark
 * and a member id when the message is sent, and back into text when it is edited.
 */

export interface MentionTarget {
  memberId: string
  /** Unique within the space. */
  label: string
}

/** People with the same name are told apart by the start of their id. */
export function mentionTargets(members: { memberId: string; name: string | null }[]) {
  const count = new Map<string, number>()
  for (const { name } of members) if (name) count.set(name, (count.get(name) ?? 0) + 1)
  return members.flatMap(({ memberId, name }): MentionTarget[] =>
    name
      ? [{ memberId, label: count.get(name) === 1 ? name : `${name}#${memberId.slice(0, 4)}` }]
      : [],
  )
}

const CODE = /(```[\s\S]*?```|`[^`\n]+`)/

/** Finds the mentions in a finished text. Code stays as it is. */
export function encodeMentions(
  text: string,
  targets: MentionTarget[],
): { body: string; mentions: string[] } {
  const clean = text.replaceAll(MENTION_MARK, '')
  if (targets.length === 0 || !clean.includes('@')) return { body: clean, mentions: [] }
  const ids = new Map(targets.map((t) => [t.label, t.memberId]))
  const labels = [...ids.keys()]
    // The longest name first, so that "@Ann Marie" is not taken for "@Ann".
    .sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_/@])@(${labels.join('|')})(?![\\p{L}\\p{N}_])`,
    'gu',
  )
  const mentions: string[] = []
  const body = clean
    .split(CODE)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(pattern, (whole, label: string) => {
            if (mentions.length >= LIMITS.mentionsPerMessage) return whole
            mentions.push(ids.get(label)!)
            return MENTION_MARK
          }),
    )
    .join('')
  return { body, mentions }
}

/** The text of a message as its author wrote it. */
export function decodeMentions(
  body: string,
  mentions: string[],
  nameOf: (memberId: string) => string,
): string {
  const rest = [...mentions]
  return body.replaceAll(MENTION_MARK, () => {
    const id = rest.shift()
    return id === undefined ? '' : `@${nameOf(id)}`
  })
}

/** The mention that is being typed in front of the cursor. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const match = /(?<![\p{L}\p{N}_/@])@([^\s@]{0,64}(?: [^\s@]{1,64})?)$/u.exec(before)
  if (!match || inCodeBlock(before)) return null
  return { start: match.index, query: match[1]! }
}

const SUGGESTIONS = 6

/** The people whose name, or a part of it, starts with what was typed. */
export function suggestMentions(query: string, targets: MentionTarget[]): MentionTarget[] {
  // A complete name needs no suggestion, so that Enter sends the message.
  if (targets.some((t) => t.label === query)) return []
  const wanted = query.toLocaleLowerCase()
  return targets
    .filter(({ label }) => {
      const name = label.toLocaleLowerCase()
      return name.startsWith(wanted) || name.split(/[\s-]+/).some((w) => w.startsWith(wanted))
    })
    .sort((a, b) => a.label.localeCompare(b.label))
    .slice(0, SUGGESTIONS)
}
