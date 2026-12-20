import { createWebAuthnVerifier } from '@exedra/core'
import { createCloudflareApp } from './app.ts'

const app = createCloudflareApp({ verifier: createWebAuthnVerifier() })

export const AccountDO = app.AccountDO
export const SpaceDO = app.SpaceDO
export const ChannelStoreDO = app.ChannelStoreDO
export const FileDO = app.FileDO
export const UsageDO = app.UsageDO
export const LimiterDO = app.LimiterDO
export default app.worker
