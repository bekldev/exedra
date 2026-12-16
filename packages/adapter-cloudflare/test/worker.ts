import { createFakeMedia, createFakeVerifier } from '@exedra/core/testing'
import { createCloudflareApp } from '../src/app.ts'

// Test entry point: same Worker and Durable Objects, with a fake passkey verifier and media relay.
const app = createCloudflareApp({ verifier: createFakeVerifier(), media: () => createFakeMedia() })

export const UserDO = app.UserDO
export const GuildDO = app.GuildDO
export const ChannelDO = app.ChannelDO
export const UsageDO = app.UsageDO
export const LimiterDO = app.LimiterDO
export default app.worker
