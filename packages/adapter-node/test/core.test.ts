import { afterAll } from 'vitest'
import { defaultConfig } from '@exedra/core'
import {
  TEST_CONFIG,
  createFakeMedia,
  createFakePush,
  createFakeVerifier,
  defineCoreSuite,
} from '@exedra/core/testing'
import { createNodeApp } from '../src/index.ts'
import { httpHarness } from './harness.ts'

const apps: ReturnType<typeof createNodeApp>[] = []
const servers: { close(): void }[] = []

afterAll(() => {
  servers.forEach((s) => s.close())
  apps.forEach((a) => a.close())
})

defineCoreSuite('the Node.js adapter', async () => {
  const app = createNodeApp({
    config: {
      ...defaultConfig('test-signing-key-0123456789abcdefghijklmnopqrstuvwxyz'),
      ...TEST_CONFIG,
    },
    verifier: createFakeVerifier(),
    media: createFakeMedia(),
    push: createFakePush(),
    clientIpHeader: 'x-test-client-ip',
  })
  const { server, port } = await app.listen(0)
  apps.push(app)
  servers.push(server)
  return httpHarness(`http://127.0.0.1:${port}`, 'x-test-client-ip')
})
