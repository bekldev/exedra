import { useCallback, useMemo } from 'react'
import type { PresenceState } from '../components/Presence.tsx'
import { t } from '../i18n/index.ts'
import type { Engine } from './engine.ts'
import { NotReadyError } from './space.ts'
import { currentEngine } from './session.ts'
import { type MemberView, type SpaceView, useApp } from './store.ts'

export function useEngine(): Engine {
  const engine = currentEngine()
  if (!engine) throw new Error('engine not started')
  return engine
}

/**
 * Resolves a member id to a display name. Member ids are random per space, so one lookup across
 * all spaces is enough; the account's own pseudonyms resolve to its own name.
 */
export function useNames(): (memberId: string) => string {
  const account = useApp((s) => s.account)
  const spaces = useApp((s) => s.spaces)
  return useCallback(
    (memberId: string) => {
      for (const space of Object.values(spaces)) {
        if (space.myMemberId === memberId) return account?.displayName ?? t('common.unknownPerson')
        const m = space.members.find((x) => x.memberId === memberId)
        if (m?.name) return m.name
      }
      return t('common.unknownPerson')
    },
    [account, spaces],
  )
}

/** The name of a direct message: the other person's profile, or their name in the guild. */
export function useDmName(): (spaceId: string) => string {
  const names = useNames()
  const spaces = useApp((s) => s.spaces)
  return useCallback(
    (spaceId: string) => {
      const space = spaces[spaceId]
      if (!space) return t('common.unknownPerson')
      const other = space.members.find((m) => m.memberId !== space.myMemberId)
      if (other?.name) return other.name
      if (space.peer) return names(space.peer.memberId)
      return t('common.unknownPerson')
    },
    [names, spaces],
  )
}

export function errorKey(
  err: unknown,
):
  | 'error.network'
  | 'error.forbidden'
  | 'error.generic'
  | 'error.rateLimited'
  | 'error.notReady'
  | 'error.limitReached'
  | 'error.storageFull' {
  if (err instanceof NotReadyError) return 'error.notReady'
  const code = (err as { code?: string } | null)?.code
  if (code === 'network') return 'error.network'
  if (code === 'forbidden') return 'error.forbidden'
  if (code === 'rate_limited') return 'error.rateLimited'
  if (code === 'limit_reached') return 'error.limitReached'
  if (code === 'storage_full') return 'error.storageFull'
  if (code === 'sync_required' || code === 'stale_epoch') return 'error.notReady'
  return 'error.generic'
}

/**
 * Whether the person confirmed this member's safety code and it still matches. A changed member
 * key no longer counts as verified.
 */
export function useVerified(): (spaceId: string, memberId: string) => boolean {
  const verified = useApp((s) => s.verified)
  const safety = useApp((s) => s.safety)
  return useCallback(
    (spaceId: string, memberId: string) => {
      const key = `${spaceId}:${memberId}`
      const entry = verified[key]
      return !!entry && !!safety[key] && entry.fingerprint === safety[key]
    },
    [verified, safety],
  )
}

/** The other member of a direct message, if they joined already. */
export function dmPeer(space: SpaceView): MemberView | null {
  return space.members.find((m) => m.memberId !== space.myMemberId) ?? null
}

/** Whether a member uses the app right now, or null if this person does not share their own status. */
export function usePresence(spaceId: string): ((memberId: string) => PresenceState) | null {
  const on = useApp((s) => s.share.online)
  const list = useApp((s) => s.presence[spaceId])
  return useMemo(() => {
    if (!on) return null
    return (memberId: string) => {
      const active = list?.[memberId]
      return active === undefined ? 'offline' : active ? 'online' : 'away'
    }
  }, [on, list])
}
