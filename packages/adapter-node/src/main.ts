import { resolve } from 'node:path'
import { createWebAuthnVerifier, defaultConfig } from '@exedra/core'
import { createNodeApp } from './index.ts'

const key = process.env.SESSION_SIGNING_KEY
if (!key || key.length < 32) {
  console.error('SESSION_SIGNING_KEY must be set to at least 32 random characters.')
  process.exit(1)
}

const storage = Number(process.env.FILE_STORAGE_GB ?? '20')
if (!Number.isFinite(storage) || storage < 0) {
  console.error('FILE_STORAGE_GB must be a number of gigabytes.')
  process.exit(1)
}

const app = createNodeApp({
  config: { ...defaultConfig(key), fileStorageBytes: storage * 1_000_000_000 },
  verifier: createWebAuthnVerifier(),
  dataDir: resolve(process.env.DATA_DIR ?? './data'),
  staticDir: resolve(process.env.STATIC_DIR ?? '../../apps/web/dist'),
  publicOrigin: process.env.PUBLIC_ORIGIN,
})

const port = Number(process.env.PORT ?? '8788')
const { port: bound } = await app.listen(port, process.env.HOST ?? '127.0.0.1')
console.warn(`Exedra (Node.js adapter) listening on port ${bound}`)
