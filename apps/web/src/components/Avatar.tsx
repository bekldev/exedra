import { initials } from '../lib/device.ts'

export function Avatar({ name, self, small }: { name: string; self?: boolean; small?: boolean }) {
  return (
    <span
      className={`avatar${self ? ' avatar-self' : ''}${small ? ' avatar-sm' : ''}`}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  )
}
