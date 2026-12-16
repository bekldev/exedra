import { createWebAuthnVerifier } from '@exedra/core'
import { createCloudflareApp } from './app.ts'

const app = createCloudflareApp({ verifier: createWebAuthnVerifier() })

export const UserDO = app.UserDO
export const GuildDO = app.GuildDO
export const ChannelDO = app.ChannelDO
export const UsageDO = app.UsageDO
export const LimiterDO = app.LimiterDO
export default app.worker
