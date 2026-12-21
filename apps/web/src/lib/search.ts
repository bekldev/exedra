import type { ChangesPage, MessagesPage, StoredMessage } from '@exedra/protocol'
import type { SecureStore } from './db.ts'
import { decodeMentions } from './mentions.ts'

/*
 * The server cannot search in messages it cannot read, so this device does it. The first search
 * in a channel loads its history once and keeps the text, encrypted like everything else that
 * is stored here. After that, only what is new or changed has to be loaded.
 */

/** What the index keeps of a message. */
export interface IndexEntry {
  seq: number
  memberId: string
  ts: number
  body: string
  mentions?: string[]
  /** Names of the attached files. */
  files?: string[]
  unverified?: true
}

/** The server side of one channel. */
export interface IndexSource {
  changes(after?: number): Promise<ChangesPage>
  page(range: { before?: number; after?: number }): Promise<MessagesPage>
  /** Null if the message cannot be read. Fails if a key is still missing. */
  open(message: StoredMessage): Promise<IndexEntry | null>
}

type IndexStore = Pick<SecureStore, 'get' | 'put' | 'delete' | 'list' | 'deletePrefix'>

interface Meta {
  v: 1
  /** Up to which edit or deletion the entries are current. */
  cursor: number
  newest: number
  /** Everything from here on is indexed; 1 means the whole history is. */
  oldest: number
  /** Changes with every write, so that other tabs notice. */
  stamp: string
}

const BLOCK = 200
const channelPrefix = (spaceId: string, channelId: string) => `search:${spaceId}:${channelId}:`

/** Runs one task at a time across all tabs, because they share the stored index. */
function exclusive<T>(name: string, task: () => Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks) return task()
  return navigator.locks.request(`exedra-${name}`, task) as Promise<T>
}

export class ChannelIndex {
  private readonly db: IndexStore
  private readonly prefix: string
  private readonly source: IndexSource
  private readonly entries = new Map<number, IndexEntry>()
  private meta: Meta | null = null
  private tail: Promise<unknown> = Promise.resolve()
  private removed = false

  constructor(db: IndexStore, prefix: string, source: IndexSource) {
    this.db = db
    this.prefix = prefix
    this.source = source
  }

  list(): Iterable<IndexEntry> {
    return this.entries.values()
  }

  /** Numbers of messages that are indexed and that exist, for showing progress. */
  progress(): { done: number; total: number } {
    if (!this.meta) return { done: 0, total: 0 }
    return { done: this.meta.newest - this.meta.oldest + 1, total: this.meta.newest }
  }

  /** Reads what is stored on this device, without asking the server. */
  load(): Promise<void> {
    return this.step(async () => undefined)
  }

  /** Takes over what changed since the last time. */
  catchUp(): Promise<void> {
    return this.step(async () => {
      if (!this.meta) {
        const { cursor, lastSeq } = await this.source.changes()
        await this.save([], { cursor, newest: lastSeq, oldest: lastSeq + 1 })
        return
      }
      for (let more = true; more;) {
        const meta: Meta = this.meta
        const page = await this.source.changes(meta.cursor)
        const touched: number[] = []
        for (const { seq, message } of page.changes) {
          // Parts that are not indexed yet arrive in their current state anyway.
          if (seq < meta.oldest || seq > meta.newest) continue
          const entry = message && (await this.source.open(message))
          if (entry) this.entries.set(seq, entry)
          else this.entries.delete(seq)
          touched.push(seq)
        }
        if (page.cursor !== meta.cursor) await this.save(touched, { cursor: page.cursor })
        more = page.more
        if (!more) await this.addNewer(page.lastSeq)
      }
    })
  }

  private async addNewer(until: number): Promise<void> {
    let newest = this.meta!.newest
    while (newest < until) {
      const { messages } = await this.source.page({ after: newest })
      const added = await this.add(messages)
      // Deleted messages leave gaps, also at the end; then there is nothing up to `until`.
      newest = messages[messages.length - 1]?.seq ?? until
      await this.save(added, { newest })
    }
  }

  /** Indexes one more page of older messages. Resolves to false when there are none left. */
  extend(): Promise<boolean> {
    return this.step(async () => {
      if (!this.meta || this.meta.oldest <= 1) return false
      const { messages, more } = await this.source.page({ before: this.meta.oldest })
      const added = await this.add(messages)
      const oldest = more ? messages[0]!.seq : 1
      await this.save(added, { oldest })
      return oldest > 1
    })
  }

  remove(): Promise<void> {
    this.removed = true
    this.entries.clear()
    this.meta = null
    return exclusive(this.prefix, () => this.db.deletePrefix(this.prefix))
  }

  private async add(messages: StoredMessage[]): Promise<number[]> {
    const added: number[] = []
    for (const message of messages) {
      const entry = await this.source.open(message)
      if (!entry) continue
      this.entries.set(entry.seq, entry)
      added.push(entry.seq)
    }
    return added
  }

  private step<T>(task: () => Promise<T>): Promise<T> {
    const run = () =>
      exclusive(this.prefix, async () => {
        if (this.removed) throw new Error('index removed')
        await this.reload()
        return task()
      })
    const next = this.tail.then(run, run)
    this.tail = next.catch(() => undefined)
    return next
  }

  /** Takes over the stored index if another tab changed it, or if this is the first use. */
  private async reload(): Promise<void> {
    const stored = await this.db.get<Meta>(`${this.prefix}meta`)
    if (stored?.stamp === this.meta?.stamp) return
    this.entries.clear()
    this.meta = stored
    if (!stored) return
    for (const block of await this.db.list<IndexEntry[]>(`${this.prefix}b:`)) {
      for (const entry of block) this.entries.set(entry.seq, entry)
    }
  }

  /** Messages first: if this is interrupted, the next run loads them once more. */
  private async save(touched: number[], change: Partial<Meta>): Promise<void> {
    for (const block of new Set(touched.map((seq) => Math.floor(seq / BLOCK)))) {
      const entries: IndexEntry[] = []
      for (let seq = block * BLOCK; seq < (block + 1) * BLOCK; seq++) {
        const entry = this.entries.get(seq)
        if (entry) entries.push(entry)
      }
      await this.db.put(`${this.prefix}b:${String(block).padStart(12, '0')}`, entries)
    }
    if (this.removed) throw new Error('index removed')
    const meta: Meta = {
      v: 1,
      cursor: 0,
      newest: 0,
      oldest: 1,
      ...this.meta,
      ...change,
      stamp: crypto.randomUUID(),
    }
    await this.db.put(`${this.prefix}meta`, meta)
    this.meta = meta
  }
}

const REFRESH_DELAY_MS = 500

/** The indexes of all channels that were searched on this device. */
export class SearchIndex {
  private readonly db: IndexStore
  private readonly sourceOf: (spaceId: string, channelId: string) => IndexSource | null
  private readonly channels = new Map<string, ChannelIndex>()
  private readonly known = new Map<string, Promise<Set<string>>>()
  private readonly listeners = new Set<() => void>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    db: IndexStore,
    sourceOf: (spaceId: string, channelId: string) => IndexSource | null,
  ) {
    this.db = db
    this.sourceOf = sourceOf
  }

  /** Called whenever there may be something new to find. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    this.listeners.forEach((l) => l())
  }

  /** The channels of a space that have an index here. */
  private indexed(spaceId: string): Promise<Set<string>> {
    let list = this.known.get(spaceId)
    if (!list) {
      list = this.db.get<string[]>(`search-channels:${spaceId}`).then((ids) => new Set(ids ?? []))
      this.known.set(spaceId, list)
    }
    return list
  }

  private async open(spaceId: string, channelId: string): Promise<ChannelIndex | null> {
    const key = channelPrefix(spaceId, channelId)
    const existing = this.channels.get(key)
    if (existing) return existing
    const source = this.sourceOf(spaceId, channelId)
    if (!source) return null
    const index = new ChannelIndex(this.db, key, source)
    this.channels.set(key, index)
    const list = await this.indexed(spaceId)
    if (!list.has(channelId)) {
      list.add(channelId)
      await this.db.put(`search-channels:${spaceId}`, [...list])
    }
    return index
  }

  entries(spaceId: string, channelId: string): Iterable<IndexEntry> {
    return this.channels.get(channelPrefix(spaceId, channelId))?.list() ?? []
  }

  progress(spaceId: string, channelIds: string[]): { done: number; total: number } {
    const sum = { done: 0, total: 0 }
    for (const id of channelIds) {
      const part = this.channels.get(channelPrefix(spaceId, id))?.progress()
      sum.done += part?.done ?? 0
      sum.total += part?.total ?? 0
    }
    return sum
  }

  /** Brings the index of these channels up to date, newest messages first. */
  async build(spaceId: string, channelIds: string[], signal: AbortSignal): Promise<void> {
    const indexes: ChannelIndex[] = []
    for (const id of channelIds) {
      const index = await this.open(spaceId, id)
      if (index) indexes.push(index)
    }
    // What is stored already can be found at once, even without a connection.
    for (const index of indexes) await index.load()
    this.emit()
    for (const index of indexes) {
      if (signal.aborted) return
      await index.catchUp()
    }
    this.emit()
    // One page per channel and round, so that no channel has to wait for a very long one.
    let open = indexes
    while (open.length > 0) {
      const rest: ChannelIndex[] = []
      for (const index of open) {
        if (signal.aborted) return
        if (await index.extend()) rest.push(index)
        this.emit()
      }
      open = rest
    }
  }

  /** A message changed. Deleted ones also have to disappear from the index soon. */
  changed(spaceId: string, channelId: string): void {
    const key = channelPrefix(spaceId, channelId)
    if (this.timers.has(key)) return
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        void this.update(spaceId, channelId).catch(() => undefined)
      }, REFRESH_DELAY_MS),
    )
  }

  private async update(spaceId: string, channelId: string): Promise<void> {
    if (!(await this.indexed(spaceId)).has(channelId)) return
    await (await this.open(spaceId, channelId))?.catchUp()
    this.emit()
  }

  /** Updates all indexes of a space and drops those of channels that are gone. */
  async refresh(spaceId: string, channelIds: string[]): Promise<void> {
    await this.prune(spaceId, channelIds)
    for (const id of await this.indexed(spaceId)) await this.update(spaceId, id)
  }

  async prune(spaceId: string, channelIds: string[]): Promise<void> {
    const list = await this.indexed(spaceId)
    const gone = [...list].filter((id) => !channelIds.includes(id))
    if (gone.length === 0) return
    for (const id of gone) {
      await this.drop(spaceId, id)
      list.delete(id)
    }
    await this.db.put(`search-channels:${spaceId}`, [...list])
    this.emit()
  }

  private async drop(spaceId: string, channelId: string): Promise<void> {
    const key = channelPrefix(spaceId, channelId)
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
    const index = this.channels.get(key)
    this.channels.delete(key)
    if (index) await index.remove()
    else await this.db.deletePrefix(key)
  }

  async forget(spaceId: string): Promise<void> {
    for (const id of await this.indexed(spaceId)) await this.drop(spaceId, id)
    this.known.delete(spaceId)
    await this.db.delete(`search-channels:${spaceId}`)
  }
}

// ---------- Matching ----------

/** Upper and lower case, accents and umlauts make no difference: "Käse" matches "kase". */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/\P{ASCII}/gu, (c) => c.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase())
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ')
}

/** The words of a query. All of them have to appear in a message. */
export function searchTerms(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))]
}

const folded = new WeakMap<IndexEntry, { names: string; text: string }>()

/** What can be found in a message: its text with the names of mentioned people, and file names. */
export function entryText(entry: IndexEntry, nameOf: (memberId: string) => string): string {
  const body = entry.mentions ? decodeMentions(entry.body, entry.mentions, nameOf) : entry.body
  return [body, ...(entry.files ?? [])].filter(Boolean).join('\n')
}

export function matches(
  entry: IndexEntry,
  terms: string[],
  nameOf: (memberId: string) => string,
): boolean {
  const names = entry.mentions?.map(nameOf).join('\n') ?? ''
  let known = folded.get(entry)
  if (!known || known.names !== names) {
    known = { names, text: fold(entryText(entry, nameOf)) }
    folded.set(entry, known)
  }
  const { text } = known
  return terms.every((term) => text.includes(term))
}

export interface Part {
  text: string
  hit: boolean
}

const BEFORE = 40
const AFTER = 160

/** The part of a text around the first match, split so that all matches can be marked. */
export function excerptParts(text: string, terms: string[]): Part[] {
  const chars = [...text.replace(/\s+/g, ' ').trim()]
  let plain = ''
  /** For every position in the folded text, the character it comes from. */
  const origin: number[] = []
  chars.forEach((char, i) => {
    const part = fold(char)
    plain += part
    for (let n = 0; n < part.length; n++) origin.push(i)
  })
  const hit = new Array<boolean>(chars.length).fill(false)
  let first = -1
  for (const term of terms) {
    for (let at = plain.indexOf(term); at >= 0; at = plain.indexOf(term, at + term.length)) {
      const start = origin[at]!
      if (first < 0 || start < first) first = start
      for (let i = start; i <= origin[at + term.length - 1]!; i++) hit[i] = true
    }
  }
  const from = Math.max(0, first - BEFORE)
  const to = Math.min(chars.length, Math.max(first, 0) + AFTER)
  const parts: Part[] = []
  if (from > 0) parts.push({ text: '…', hit: false })
  for (let i = from; i < to; i++) {
    const last = parts[parts.length - 1]
    if (last && last.hit === hit[i]) last.text += chars[i]
    else parts.push({ text: chars[i]!, hit: hit[i]! })
  }
  if (to < chars.length) parts.push({ text: '…', hit: false })
  return parts
}
