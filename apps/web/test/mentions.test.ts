import { describe, expect, it } from 'vitest'
import { MENTION_MARK as M } from '@exedra/protocol'
import { parseMessage } from '../src/lib/format.ts'
import {
  decodeMentions,
  encodeMentions,
  mentionQuery,
  mentionTargets,
  suggestMentions,
} from '../src/lib/mentions.ts'

const members = [
  { memberId: 'ann00001', name: 'Ann' },
  { memberId: 'annm0001', name: 'Ann Marie' },
  { memberId: 'bob10001', name: 'Bob (Büro)' },
  { memberId: 'eva10001', name: 'Eva' },
  { memberId: 'eva20001', name: 'Eva' },
  { memberId: 'none0001', name: null },
]
const targets = mentionTargets(members)
const nameOf = (id: string) => targets.find((t) => t.memberId === id)?.label ?? '?'

describe('mentions', () => {
  it('turns names into marks and back', () => {
    const text = 'Hallo @Ann Marie, @Ann und @Bob (Büro)! @Eva#eva2?'
    const { body, mentions } = encodeMentions(text, targets)
    expect(body).toBe(`Hallo ${M}, ${M} und ${M}! ${M}?`)
    expect(mentions).toEqual(['annm0001', 'ann00001', 'bob10001', 'eva20001'])
    expect(decodeMentions(body, mentions, nameOf)).toBe(text)
  })

  it('copes with every character a name can have', () => {
    for (const name of ['Hans-Peter', 'a.b*c+d?', '^$|/\\', '[x]{2}(y)', 'Zoë 🦔', "O'Neil & Co"]) {
      const target = mentionTargets([{ memberId: 'x0000001', name }])
      expect(encodeMentions(`Hi @${name} da`, target), name).toEqual({
        body: `Hi ${M} da`,
        mentions: ['x0000001'],
      })
    }
  })

  it('leaves everything else alone', () => {
    for (const text of [
      'mail@Ann',
      'https://example.org/@Ann',
      '@Anna',
      '@Eva',
      '@Unbekannt',
      'nutze `@Ann` hier',
      '```\n@Ann\n```',
    ]) {
      expect(encodeMentions(text, targets)).toEqual({ body: text, mentions: [] })
    }
    // Typed marks could shift the others.
    expect(encodeMentions(`${M}@Ann`, targets)).toEqual({ body: M, mentions: ['ann00001'] })
    const many = encodeMentions('@Ann '.repeat(60), targets)
    expect(many.mentions).toHaveLength(50)
    expect(many.body.split(M)).toHaveLength(51)
  })

  it('shows mentions in reading order, also inside other formatting', () => {
    const people = ['A', 'B', 'C', 'D'].map((name) => ({ memberId: name, name }))
    expect(parseMessage(`${M} **x ${M}** https://a.example/${M} \`${M}\``, people)).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'mention', memberId: 'A', name: 'A' },
          { type: 'text', text: ' ' },
          {
            type: 'bold',
            children: [
              { type: 'text', text: 'x ' },
              { type: 'mention', memberId: 'B', name: 'B' },
            ],
          },
          { type: 'text', text: ' ' },
          { type: 'link', text: 'https://a.example/', href: 'https://a.example/' },
          { type: 'mention', memberId: 'C', name: 'C' },
          { type: 'text', text: ' ' },
          { type: 'code', text: '@D' },
        ],
      },
    ])
    // More marks than people, as a manipulated message could have.
    expect(parseMessage(`a${M}b`)).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      },
    ])
  })

  it('suggests people while a name is typed', () => {
    const at = (text: string) => mentionQuery(text, text.length)
    expect(at('Hallo @An')).toEqual({ start: 6, query: 'An' })
    expect(at('@Ann M')).toEqual({ start: 0, query: 'Ann M' })
    expect(at('@')).toEqual({ start: 0, query: '' })
    for (const text of ['mail@An', '@Ann ', 'kein', '`` ```\n@An']) expect(at(text)).toBeNull()
    const labels = (query: string) => suggestMentions(query, targets).map((t) => t.label)
    expect(labels('an')).toEqual(['Ann', 'Ann Marie'])
    expect(labels('mar')).toEqual(['Ann Marie'])
    expect(labels('ev')).toEqual(['Eva#eva1', 'Eva#eva2'])
    expect(labels('Ann')).toEqual([])
    expect(labels('Ann hat')).toEqual([])
  })
})
