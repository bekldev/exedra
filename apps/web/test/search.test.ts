import { describe, expect, it } from 'vitest'
import { MENTION_MARK, type StoredMessage } from '@exedra/protocol'
import {
  ChannelIndex,
  type IndexEntry,
  type IndexSource,
  SearchIndex,
  entryText,
  excerptParts,
  matches,
  searchTerms,
} from '../src/lib/search.ts'

const PAGE = 200

/** Keeps values the way the real store does: as copies. */
function createDb() {
  const data = new Map<string, string>()
  const under = (prefix: string) => [...data.keys()].filter((k) => k.startsWith(prefix)).sort()
  return {
    data,
    get: async <T>(slot: string) =>
      data.has(slot) ? (JSON.parse(data.get(slot)!) as T) : (null as T | null),
    put: async (slot: string, value: unknown) => void data.set(slot, JSON.stringify(value)),
    delete: async (slot: string) => void data.delete(slot),
    list: async <T>(prefix: string) => under(prefix).map((k) => JSON.parse(data.get(k)!) as T),
    deletePrefix: async (prefix: string) => under(prefix).forEach((k) => data.delete(k)),
  }
}

/** A channel on a server that behaves like the real one. */
function createChannel() {
  const messages = new Map<number, string>()
  const changes = new Map<number, number>()
  let lastSeq = 0
  let change = 0
  const calls: string[] = []
  const stored = (seq: number) => ({ seq, data: messages.get(seq)! }) as StoredMessage
  const note = (seq: number) => {
    changes.delete(seq)
    changes.set(seq, ++change)
  }
  const source: IndexSource = {
    changes: async (after) => {
      calls.push('changes')
      const all = after === undefined ? [] : [...changes].filter(([, n]) => n > after)
      const rows = all.slice(0, PAGE)
      return {
        changes: rows.map(([seq]) => ({ seq, message: messages.has(seq) ? stored(seq) : null })),
        cursor: rows.at(-1)?.[1] ?? change,
        lastSeq,
        more: all.length > rows.length,
      }
    },
    page: async ({ before, after }) => {
      calls.push('page')
      const seqs = [...messages.keys()].sort((a, b) => a - b)
      const found =
        after !== undefined
          ? seqs.filter((s) => s > after).slice(0, PAGE)
          : seqs.filter((s) => s < before!).slice(-PAGE)
      return {
        messages: found.map(stored),
        lastSeq,
        more: found.length > 0 && seqs[0]! < found[0]!,
      }
    },
    open: async (m) =>
      m.data === 'unreadable' ? null : { seq: m.seq, memberId: 'a', ts: m.seq, body: m.data },
  }
  return {
    source,
    calls,
    add: (body: string) => void messages.set(++lastSeq, body),
    edit: (seq: number, body: string) => {
      messages.set(seq, body)
      note(seq)
    },
    remove: (seq: number) => {
      messages.delete(seq)
      note(seq)
    },
    expected: () => [...messages].filter(([, b]) => b !== 'unreadable').sort(([a], [b]) => a - b),
  }
}

const content = (index: ChannelIndex) =>
  [...index.list()].map((e) => [e.seq, e.body]).sort((a, b) => Number(a[0]) - Number(b[0]))
const finish = async (index: ChannelIndex) => {
  while (await index.extend());
}

describe('search index', () => {
  it('loads the newest messages first and then the rest', async () => {
    const channel = createChannel()
    for (let i = 1; i <= 950; i++) channel.add(`m${i}`)
    channel.edit(7, 'unreadable')
    for (let i = 300; i < 520; i++) channel.remove(i)
    const index = new ChannelIndex(createDb(), 'c:', channel.source)
    await index.catchUp()
    expect(await index.extend()).toBe(true)
    expect(content(index)).toHaveLength(200)
    expect(content(index).at(-1)).toEqual([950, 'm950'])
    await finish(index)
    expect(content(index)).toEqual(channel.expected())
    expect(index.progress()).toEqual({ done: 950, total: 950 })
  })

  it('continues where it stopped and takes over changes made in the meantime', async () => {
    const channel = createChannel()
    const db = createDb()
    for (let i = 1; i <= 700; i++) channel.add(`m${i}`)
    const first = new ChannelIndex(db, 'c:', channel.source)
    await first.catchUp()
    await first.extend()

    // While the app is closed: changes in both the indexed and the missing part, and news.
    channel.edit(650, 'edited')
    channel.remove(600)
    channel.edit(10, 'old edited')
    channel.remove(20)
    for (let i = 0; i < 450; i++) channel.add(`new ${i}`)
    channel.remove(1150)
    channel.remove(1149)
    const second = new ChannelIndex(db, 'c:', channel.source)
    await second.load()
    expect(content(second)).toHaveLength(200)
    await second.catchUp()
    await finish(second)
    expect(content(second)).toEqual(channel.expected())
    // Nothing of a deleted message stays on the device.
    expect([...db.data.values()].join()).not.toContain('"m600"')

    channel.calls.length = 0
    await second.catchUp()
    expect(channel.calls).toEqual(['changes'])

    // More changes than fit into one answer.
    for (let i = 100; i < 550; i++) channel.edit(i, `again ${i}`)
    await second.catchUp()
    expect(content(second)).toEqual(channel.expected())
  })

  it('notices what another tab stored', async () => {
    const channel = createChannel()
    const db = createDb()
    for (let i = 1; i <= 450; i++) channel.add(`m${i}`)
    const a = new ChannelIndex(db, 'c:', channel.source)
    const b = new ChannelIndex(db, 'c:', channel.source)
    for (const tab of [a, b]) await tab.catchUp()
    await a.extend()
    await b.extend()
    channel.edit(440, 'edited')
    await a.catchUp()
    channel.add('last')
    await b.catchUp()
    await b.extend()
    await a.load()
    expect(content(a)).toEqual(channel.expected())
    expect(content(b)).toEqual(channel.expected())
  })

  it('repeats a step that was interrupted', async () => {
    const channel = createChannel()
    for (let i = 1; i <= 30; i++) channel.add(`m${i}`)
    let locked = true
    const source: IndexSource = {
      ...channel.source,
      open: async (m) => {
        if (locked && m.seq === 12) throw new Error('key missing')
        return channel.source.open(m)
      },
    }
    const index = new ChannelIndex(createDb(), 'c:', source)
    await index.catchUp()
    await expect(index.extend()).rejects.toThrow('key missing')
    locked = false
    await finish(index)
    expect(content(index)).toEqual(channel.expected())
  })

  it('removes the indexes of deleted channels and forgotten spaces', async () => {
    const db = createDb()
    const channels = { one: createChannel(), two: createChannel() }
    for (const c of Object.values(channels)) c.add('text')
    const index = new SearchIndex(
      db,
      (_, id) => channels[id as keyof typeof channels]?.source ?? null,
    )
    await index.build('s', ['one', 'two'], new AbortController().signal)
    expect([...index.entries('s', 'one')]).toHaveLength(1)
    await index.prune('s', ['two'])
    expect([...index.entries('s', 'one')]).toHaveLength(0)
    expect([...db.data.keys()].filter((k) => k.includes('one'))).toEqual([])
    expect([...index.entries('s', 'two')]).toHaveLength(1)
    await index.forget('s')
    expect([...db.data.keys()]).toEqual([])
  })
})

describe('matching', () => {
  const nameOf = (id: string) => ({ ann: 'Ann Öztürk' })[id] ?? '?'
  const entry = (body: string, more: Partial<IndexEntry> = {}): IndexEntry => ({
    seq: 1,
    memberId: 'a',
    ts: 0,
    body,
    ...more,
  })
  const find = (e: IndexEntry, query: string) => matches(e, searchTerms(query), nameOf)

  it('ignores case, accents and the order of words', () => {
    const e = entry('Morgen gibt es Käsekuchen auf der STRASSE')
    for (const q of ['käse', 'KASE', 'kuchen morgen', 'straße', 'kuch']) {
      expect(find(e, q), q).toBe(true)
    }
    for (const q of ['kuchen gestern', 'kaese']) expect(find(e, q), q).toBe(false)
  })

  it('finds mentioned people and file names', () => {
    const e = entry(`Danke ${MENTION_MARK}`, { mentions: ['ann'], files: ['Strand 1.jpg'] })
    expect(entryText(e, nameOf)).toBe('Danke @Ann Öztürk\nStrand 1.jpg')
    expect(find(e, 'ozturk')).toBe(true)
    expect(find(e, 'strand')).toBe(true)
  })

  it('marks the matches in a short excerpt', () => {
    const marked = (text: string, query: string) =>
      excerptParts(text, searchTerms(query))
        .map((p) => (p.hit ? `[${p.text}]` : p.text))
        .join('')
    expect(marked('Der Käse und\nmehr KASE', 'kase')).toBe('Der [Käse] und mehr [KASE]')
    expect(marked('Große Straße 🦔 da', 'strass 🦔')).toBe('Große [Straß]e [🦔] da')
    const long = marked(`${'a '.repeat(100)}Ziel ${'b '.repeat(200)}`, 'ziel')
    expect(long).toMatch(/^…(a ){20}\[Ziel\] (b ?)+…$/)
    expect(marked('kein Treffer', 'x')).toBe('kein Treffer')
  })
})
