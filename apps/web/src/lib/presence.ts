import { store } from './store.ts'

export { SHARE_NOTHING, type Share } from './store.ts'

/** How often a device says that someone is still typing. */
export const TYPING_EVERY_MS = 3_000
/** How long others see it after the last notice. */
export const TYPING_SHOW_MS = 7_000
/** Older notices are dropped, so that a server cannot replay them later. */
export const TYPING_MAX_AGE_MS = 30_000

/** Shows that a member is typing in a channel until no notice has come for a while. */
export function showTyping(channelId: string, memberId: string): void {
  const until = Date.now() + TYPING_SHOW_MS
  store.set((s) => ({
    typing: { ...s.typing, [channelId]: { ...s.typing[channelId], [memberId]: until } },
  }))
  setTimeout(() => {
    if ((store.get().typing[channelId]?.[memberId] ?? 0) <= Date.now()) {
      stopTyping(channelId, memberId)
    }
  }, TYPING_SHOW_MS + 50)
}

export function stopTyping(channelId: string, memberId: string): void {
  const current = store.get().typing[channelId]
  if (!current || !(memberId in current)) return
  store.set((s) => {
    const rest = Object.fromEntries(
      Object.entries(s.typing[channelId] ?? {}).filter(([id]) => id !== memberId),
    )
    return { typing: { ...s.typing, [channelId]: rest } }
  })
}
