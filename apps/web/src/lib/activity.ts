/** Without any input for this long, the person counts as away even if the app is visible. */
const IDLE_MS = 3 * 60_000

/** Reports whether someone is using the app right now: visible, and touched a moment ago. */
export function watchActivity(onChange: (active: boolean) => void): () => void {
  let active = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const set = (next: boolean) => {
    if (next === active) return
    active = next
    onChange(next)
  }
  const touch = () => {
    clearTimeout(timer)
    if (document.visibilityState !== 'visible') {
      set(false)
      return
    }
    set(true)
    timer = setTimeout(() => set(false), IDLE_MS)
  }
  const leave = () => {
    clearTimeout(timer)
    set(false)
  }

  const inputs = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'focus'] as const
  for (const name of inputs) window.addEventListener(name, touch, { passive: true })
  document.addEventListener('visibilitychange', touch)
  window.addEventListener('pagehide', leave)
  touch()
  return () => {
    clearTimeout(timer)
    for (const name of inputs) window.removeEventListener(name, touch)
    document.removeEventListener('visibilitychange', touch)
    window.removeEventListener('pagehide', leave)
  }
}
