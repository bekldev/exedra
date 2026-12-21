import { useState } from 'react'
import { X } from 'lucide-react'
import type { Role } from '@exedra/protocol'
import { t } from '../i18n/index.ts'
import { PresenceDot } from '../components/Presence.tsx'
import { errorKey, useEngine, useNames, usePresence, useVerified } from '../lib/hooks.ts'
import { type MemberView, type SpaceView, navigate } from '../lib/store.ts'
import { ConfirmDialog, SafetyCodeDialog } from './Dialogs.tsx'

const ROLE_ORDER: Role[] = ['owner', 'admin', 'member']
const ROLE_LABEL = { owner: 'role.owner', admin: 'role.admin', member: 'role.member' } as const

export function MemberPanel({ space, onClose }: { space: SpaceView; onClose: () => void }) {
  const engine = useEngine()
  const names = useNames()
  const isVerified = useVerified()
  const presence = usePresence(space.spaceId)
  const guild = space
  const me = space.myMemberId
  const [open, setOpen] = useState<string | null>(null)
  const [safety, setSafety] = useState<MemberView | null>(null)
  const [kick, setKick] = useState<MemberView | null>(null)
  const [error, setError] = useState<string | null>(null)

  const canRemove = (m: MemberView) =>
    m.memberId !== me &&
    m.role !== 'owner' &&
    (guild.myRole === 'owner' || (guild.myRole === 'admin' && m.role === 'member'))

  const openDm = async (m: MemberView) => {
    try {
      const dmId = await engine.openDm(space.spaceId, m.memberId)
      navigate({ name: 'dm', spaceId: dmId })
    } catch (err) {
      setError(t(errorKey(err)))
    }
  }

  const setRole = async (m: MemberView, role: 'admin' | 'member') => {
    try {
      await engine.space(space.spaceId)?.setRole(m.memberId, role)
    } catch (err) {
      setError(t(errorKey(err)))
    }
  }

  return (
    <aside className="panel" aria-label={t('members.title')}>
      <div className="row-between">
        <h2 className="title-md">{t('members.title')}</h2>
        <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      {error ? (
        <p className="body-sm error-text" role="alert">
          {error}
        </p>
      ) : null}
      {ROLE_ORDER.map((role) => {
        const members = guild.members.filter((m) => m.role === role && !m.left)
        if (members.length === 0) return null
        return (
          <section key={role} className="stack">
            <h3 className="section-head">
              {t(ROLE_LABEL[role])} · {members.length}
            </h3>
            {members.map((m) => (
              <div key={m.memberId}>
                <button
                  type="button"
                  className="member-row nav-item"
                  aria-expanded={open === m.memberId}
                  onClick={() => setOpen(open === m.memberId ? null : m.memberId)}
                >
                  <span className="name">
                    {presence ? <PresenceDot state={presence(m.memberId)} /> : null}
                    <span>{names(m.memberId)}</span>
                  </span>
                  {m.memberId === me ? (
                    <span className="label-md muted">{t('members.you')}</span>
                  ) : isVerified(space.spaceId, m.memberId) ? (
                    <span className="badge badge-verified">{t('safety.verified')}</span>
                  ) : null}
                </button>
                {open === m.memberId && m.memberId !== me ? (
                  <div className="stack nav-sub">
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      onClick={() => void openDm(m)}
                    >
                      {t('members.message')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      onClick={() => setSafety(m)}
                    >
                      {t('safety.check')}
                    </button>
                    {guild.myRole === 'owner' && m.role === 'member' ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-small"
                        onClick={() => void setRole(m, 'admin')}
                      >
                        {t('members.makeAdmin')}
                      </button>
                    ) : null}
                    {guild.myRole === 'owner' && m.role === 'admin' ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-small"
                        onClick={() => void setRole(m, 'member')}
                      >
                        {t('members.makeMember')}
                      </button>
                    ) : null}
                    {canRemove(m) ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-small error-text"
                        onClick={() => setKick(m)}
                      >
                        {t('members.remove')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </section>
        )
      })}
      {safety ? (
        <SafetyCodeDialog
          spaceId={space.spaceId}
          memberId={safety.memberId}
          name={names(safety.memberId)}
          onClose={() => setSafety(null)}
        />
      ) : null}
      {kick ? (
        <ConfirmDialog
          title={t('members.removeTitle', { name: names(kick.memberId) })}
          body={t('members.removeBody')}
          confirmLabel={t('members.remove')}
          danger
          onClose={() => setKick(null)}
          onConfirm={async () => {
            await engine.space(space.spaceId)?.kick(kick.memberId)
          }}
        />
      ) : null}
    </aside>
  )
}
