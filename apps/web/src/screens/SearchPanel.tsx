import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { ShieldAlert, X } from 'lucide-react'
import { formatDay, formatTime, t } from '../i18n/index.ts'
import { errorKey, useEngine, useNames } from '../lib/hooks.ts'
import { type IndexEntry, entryText, excerptParts, matches, searchTerms } from '../lib/search.ts'
import { type ChannelView, type SearchState, type SpaceView, store, useApp } from '../lib/store.ts'

const PAGE = 50

interface Hit {
  channelId: string
  entry: IndexEntry
}

const update = (change: Partial<SearchState>) =>
  store.set((s) => (s.search ? { search: { ...s.search, ...change } } : {}))

const close = () => store.set({ search: null })

/** Searches messages on this device. The server never learns what someone looks for. */
export function SearchPanel({ space, channel }: { space: SpaceView; channel: ChannelView }) {
  const engine = useEngine()
  const names = useNames()
  const search = useApp((s) => s.search)
  const status = useApp((s) => s.status[space.spaceId])
  const [version, setVersion] = useState(0)
  const [building, setBuilding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [limit, setLimit] = useState(PAGE)
  const input = useRef<HTMLInputElement>(null)

  const { spaceId } = space
  const query = search?.query ?? ''
  const author = search?.author ?? null
  const wholeSpace = space.kind === 'guild' && search?.scope === 'space'
  const active = query.trim().length > 0
  const channelIds = useMemo(
    () =>
      wholeSpace ? space.channels.filter((c) => c.kind === 'text').map((c) => c.id) : [channel.id],
    [wholeSpace, space.channels, channel.id],
  )
  // The list object changes with every update of the space, its content hardly ever.
  const channelKey = channelIds.join(' ')

  useEffect(() => input.current?.focus(), [])

  useEffect(() => engine.search.onChange(() => setVersion((v) => v + 1)), [engine])

  useEffect(() => {
    if (!active) return
    const abort = new AbortController()
    setError(null)
    setBuilding(true)
    engine.search
      .build(spaceId, channelKey.split(' '), abort.signal)
      .catch((err: unknown) => {
        if (!abort.signal.aborted) setError(t(errorKey(err)))
      })
      .finally(() => {
        if (!abort.signal.aborted) setBuilding(false)
      })
    return () => abort.abort()
    // Once a missing key has arrived, the search continues.
  }, [engine, spaceId, channelKey, active, status])

  const wanted = useDeferredValue(query)
  const terms = useMemo(() => searchTerms(wanted), [wanted])
  const hits = useMemo(() => {
    const found: Hit[] = []
    if (terms.length === 0) return found
    for (const channelId of channelKey.split(' ')) {
      for (const entry of engine.search.entries(spaceId, channelId)) {
        if (author && entry.memberId !== author) continue
        if (matches(entry, terms, names)) found.push({ channelId, entry })
      }
    }
    return found.sort((a, b) => b.entry.ts - a.entry.ts || b.entry.seq - a.entry.seq)
    // The version stands for the content of the index.
  }, [engine, spaceId, channelKey, terms, author, names, version])

  const { done, total } = engine.search.progress(spaceId, channelKey.split(' '))
  const percent = total > 0 ? Math.floor((done / total) * 100) : 0

  const open = ({ channelId, entry }: Hit) => {
    engine.openMessage(spaceId, channelId, entry.seq)
    // On small screens the panel covers the messages.
    if (!window.matchMedia('(min-width: 1100px)').matches) close()
  }

  return (
    <aside
      className="panel search-panel"
      aria-label={t('search.title')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close()
      }}
    >
      <div className="row-between">
        <h2 className="title-md">{t('search.title')}</h2>
        <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={close}>
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <form className="stack" role="search" onSubmit={(e) => e.preventDefault()}>
        <input
          ref={input}
          type="search"
          className="input"
          value={query}
          maxLength={200}
          autoComplete="off"
          aria-label={t('search.query')}
          placeholder={t('search.query')}
          onChange={(e) => {
            update({ query: e.target.value })
            setLimit(PAGE)
          }}
        />
        {space.kind === 'guild' ? (
          <>
            <select
              className="select"
              aria-label={t('search.scope')}
              value={wholeSpace ? 'space' : 'channel'}
              onChange={(e) => update({ scope: e.target.value === 'space' ? 'space' : 'channel' })}
            >
              <option value="channel">{t('search.thisChannel')}</option>
              <option value="space">{t('search.wholeServer')}</option>
            </select>
            <select
              className="select"
              aria-label={t('search.author')}
              value={author ?? ''}
              onChange={(e) => update({ author: e.target.value || null })}
            >
              <option value="">{t('search.everyone')}</option>
              {space.members.map((m) => (
                <option key={m.memberId} value={m.memberId}>
                  {names(m.memberId)}
                </option>
              ))}
            </select>
          </>
        ) : null}
      </form>
      {active ? (
        <p className="body-sm muted" role="status">
          {hits.length === 1 ? t('search.oneHit') : t('search.hits', { count: hits.length })}
          {building && done < total ? ` ${t('search.building', { percent })}` : ''}
        </p>
      ) : (
        <p className="body-sm muted">{t('search.hint')}</p>
      )}
      {active && error ? (
        <p className="body-sm error-text" role="alert">
          {error}
        </p>
      ) : null}
      {hits.length > 0 ? (
        <ul className="search-hits" aria-label={t('search.results')}>
          {hits.slice(0, limit).map((hit) => {
            const { entry, channelId } = hit
            const place = space.channels.find((c) => c.id === channelId)?.name
            return (
              <li key={`${channelId}:${entry.seq}`}>
                <button type="button" className="search-hit" onClick={() => open(hit)}>
                  <span className="search-meta">
                    <span className="quote-name">{names(entry.memberId)}</span>
                    {entry.unverified ? (
                      <ShieldAlert
                        size={12}
                        strokeWidth={1.5}
                        role="img"
                        aria-label={t('message.unverified')}
                      />
                    ) : null}
                    <time dateTime={new Date(entry.ts).toISOString()}>
                      {formatDay(entry.ts)}, {formatTime(entry.ts)}
                    </time>
                    {wholeSpace && place ? <span>#{place}</span> : null}
                  </span>
                  <span className="search-text">
                    {excerptParts(entryText(entry, names), terms).map((part, i) =>
                      part.hit ? <mark key={i}>{part.text}</mark> : part.text,
                    )}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
      {hits.length > limit ? (
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => setLimit((n) => n + PAGE)}
        >
          {t('search.more')}
        </button>
      ) : null}
    </aside>
  )
}
