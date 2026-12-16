import { useState } from 'react'
import { X } from 'lucide-react'
import type { GuildSnapshot, MemberInfo, Role } from '@exedra/protocol'
import { t } from '../i18n/index.ts'
import { api } from '../lib/api.ts'
import { errorKey, useEngine } from '../lib/hooks.ts'
import { navigate, useApp } from '../lib/store.ts'
import { ConfirmDialog, SafetyCodeDialog } from './Dialogs.tsx'

const ROLE_ORDER: Role[] = ['owner', 'admin', 'member']
const ROLE_LABEL = { owner: 'role.owner', admin: 'role.admin', member: 'role.member' } as const

export function MemberPanel({
  guild,
  channelId,
  onClose,
}: {
  guild: GuildSnapshot
  channelId: string
  onClose: () => void
}) {
  const engine = useEngine()
  const me = useApp((s) => s.me)!
  const verified = useApp((s) => s.verified)
  const [open, setOpen] = useState<string | null>(null)
  const [safety, setSafety] = useState<MemberInfo | null>(null)
  const [kick, setKick] = useState<MemberInfo | null>(null)
  const [error, setError] = useState<string | null>(null)

  const canRemove = (m: MemberInfo) =>
    m.userId !== me.userId &&
    m.role !== 'owner' &&
    (guild.myRole === 'owner' || (guild.myRole === 'admin' && m.role === 'member'))

  const openDm = async (m: MemberInfo) => {
    try {
      const { channelId: dmId } = await api.post<{ channelId: string }>('/dms', {
        userId: m.userId,
      })
      await engine.refreshMe()
      void engine.syncChannel(dmId)
      navigate({ name: 'dm', channelId: dmId })
    } catch (err) {
      setError(t(errorKey(err)))
    }
  }

  const setRole = async (m: MemberInfo, role: 'admin' | 'member') => {
    try {
      await api.patch(`/guilds/${guild.id}/members/${m.userId}`, { role })
      await engine.refreshGuild(guild.id)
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
        const members = guild.members.filter((m) => m.role === role)
        if (members.length === 0) return null
        return (
          <section key={role} className="stack">
            <h3 className="section-head">
              {t(ROLE_LABEL[role])} · {members.length}
            </h3>
            {members.map((m) => (
              <div key={m.userId}>
                <button
                  type="button"
                  className="member-row nav-item"
                  aria-expanded={open === m.userId}
                  onClick={() => setOpen(open === m.userId ? null : m.userId)}
                >
                  <span className="name">
                    <span className="dot" aria-hidden="true" />
                    <span>{m.displayName}</span>
                  </span>
                  {m.userId === me.userId ? (
                    <span className="label-md muted">{t('members.you')}</span>
                  ) : verified[m.userId] ? (
                    <span className="badge badge-verified">{t('safety.verified')}</span>
                  ) : null}
                </button>
                {open === m.userId && m.userId !== me.userId ? (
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
          peerId={safety.userId}
          peerName={safety.displayName}
          channelId={channelId}
          onClose={() => setSafety(null)}
        />
      ) : null}
      {kick ? (
        <ConfirmDialog
          title={t('members.removeTitle', { name: kick.displayName })}
          body={t('members.removeBody')}
          confirmLabel={t('members.remove')}
          danger
          onClose={() => setKick(null)}
          onConfirm={async () => {
            await api.del(`/guilds/${guild.id}/members/${kick.userId}`)
            await engine.refreshGuild(guild.id)
          }}
        />
      ) : null}
    </aside>
  )
}
