import { useCallback } from 'react'
import { t } from '../i18n/index.ts'
import type { Engine } from './engine.ts'
import { currentEngine } from './session.ts'
import { useApp } from './store.ts'

export function useEngine(): Engine {
  const engine = currentEngine()
  if (!engine) throw new Error('engine not started')
  return engine
}

/** Resolves a user id to a display name from everything the client currently knows. */
export function useNames(): (userId: string) => string {
  const me = useApp((s) => s.me)
  const guilds = useApp((s) => s.guilds)
  return useCallback(
    (userId: string) => {
      if (me?.userId === userId) return me.displayName
      for (const g of Object.values(guilds)) {
        const m = g.members.find((x) => x.userId === userId)
        if (m) return m.displayName
      }
      const dm = me?.dms.find((d) => d.peerId === userId)
      if (dm) return dm.peerName
      return t('common.unknownPerson')
    },
    [me, guilds],
  )
}

export function errorKey(
  err: unknown,
): 'error.network' | 'error.forbidden' | 'error.generic' | 'error.rateLimited' {
  const code = (err as { code?: string } | null)?.code
  if (code === 'network') return 'error.network'
  if (code === 'forbidden') return 'error.forbidden'
  if (code === 'rate_limited') return 'error.rateLimited'
  return 'error.generic'
}
