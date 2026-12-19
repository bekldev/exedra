import { useSyncExternalStore } from 'react'
import { CallSession, type CallSnapshot } from './call.ts'
import type { Engine } from './engine.ts'

let session: CallSession | null = null
let snapshot: CallSnapshot | null = null
let unsubscribe: (() => void) | null = null
const listeners = new Set<() => void>()

function notify(): void {
  listeners.forEach((l) => l())
}

export async function joinCall(engine: Engine, spaceId: string, channelId: string): Promise<void> {
  if (session && !session.isClosed) {
    if (session.channelId === channelId) return
    await leaveCall()
  }
  const next = await CallSession.join(engine, spaceId, channelId)
  session = next
  unsubscribe = next.subscribe((s) => {
    snapshot = next.isClosed ? null : s
    if (next.isClosed) {
      session = null
      unsubscribe?.()
      unsubscribe = null
    }
    notify()
  })
}

export async function leaveCall(): Promise<void> {
  const current = session
  if (!current) return
  await current.leave()
  session = null
  snapshot = null
  unsubscribe?.()
  unsubscribe = null
  notify()
}

export function activeSession(): CallSession | null {
  return session
}

export function useActiveCall(): CallSnapshot | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => snapshot,
  )
}
