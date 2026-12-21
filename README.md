# Exedra

Exedra is a chat platform similar to Discord in which the operator cannot read any content. Text channels, direct messages and voice and video calls are end-to-end encrypted, with keys distributed through MLS (RFC 9420). The server runs on Cloudflare Workers and Durable Objects and only stores and forwards ciphertext. A Node.js adapter runs the same core on your own hardware.

## Security model

- **Content** (messages, server and channel names, display names, device labels, calls) is encrypted on the device. The server never holds a key that opens it.
- **Files** are encrypted on the device with a key of their own, which travels inside the encrypted message together with the file's name and type. The server sees the size of a file, rounded up by padding, and which message it belongs to. Place, time and device data is removed from JPEG, PNG and WebP images before they are sent. Other files, such as videos and PDFs, are sent unchanged. Deleting a message deletes its files.
- **Links** in messages are recognised on the device. Exedra never loads a preview of them, because that would reveal which links are shared.
- **Replies and mentions** are part of the encrypted message, so the server does not learn who is answered or mentioned. A quote is always loaded from the original message and never copied into the reply.
- **Reactions** are encrypted and padded. The server sees which member reacted to which message, but not with which emoji.
- **Search** runs on the device, so the server does not learn what someone looks for. The first search loads the history of the channel or server and keeps it encrypted on the device with a key that cannot be exported. Edited and deleted messages are updated there the next time the app is connected.
- **Online status and typing** are off until someone turns them on, and only those who share their own see the others'. The setting is part of the encrypted keyring. Which channel someone types in is encrypted with the server's key, so the server only passes on that a member is typing. Whether a member is online is known to the server anyway, because their app is connected.
- **History** stays on the server for good. Every device of an account and every new member of a server can read it. A server rotates to a new key when someone is removed, so removed members cannot read anything written after that.
- **Accounts** are protected by a passkey. An account key, unwrapped with the passkey's PRF extension or handed over by a one-time link from another device, opens an encrypted keyring on the server with all memberships. For passkeys without PRF support, a recovery code can unlock the account key after signing in. The server stores only the sealed key, never the code.
- **Removed devices**: when a device is removed, another device of the account creates a new account key and encrypts the whole keyring again, before it gives every server new secrets and keys. A copy of the old account key then no longer opens the keyring. The other devices, passkeys and the recovery code get the new key sealed for each of them (X-Wing), so nobody has to unlock anything again. A recovery code that was created on the removed device ends with it. What the removed device could read before, it may have kept. Pseudonyms and the keys that sign messages stay the same.
- **Pseudonyms**: inside each server or direct message, members and devices have their own random ids. The stored data does not show which account belongs to which server.
- **What the operator can still see**: IP addresses, when requests happen and how large they are. Someone watching live traffic can therefore guess who is active where. Exedra does not hide this.
- **Notifications** say only that there is something new, never what or from whom. Where a tap leads is encrypted for the receiving browser. The push services of Google, Apple, Mozilla and Microsoft see when a device gets a push. Each server stores a device's push address encrypted with a key derived from `SESSION_SIGNING_KEY`, which is not in the database, so the stored data does not link pseudonyms. If that key changes, devices register again the next time the app opens. Apps tell the server whether they are in use at the moment; this is not kept.

## Deploying to Cloudflare (recommended)

Everything fits into the free Cloudflare plan. No payment method is needed. The free plan stores 5 GB in total, for messages and files of all environments together. `FILE_STORAGE_GB` in `wrangler.jsonc` limits the files of each environment, so that they cannot push out messages. A single file can have up to 25 MB.

1. Create a free Cloudflare account and choose a `workers.dev` subdomain.
2. Create an API token with the permissions **Account · Workers Scripts · Edit** and **Account · Account Settings · Read**.
3. Optional, for voice and video: create a Cloudflare Realtime (SFU) app and note its app ID and token.
4. Generate a signing key: `openssl rand -base64 48`.
5. In the GitHub repository, create the environments `staging` and `production` and add the following to each environment:
   - secret `CLOUDFLARE_API_TOKEN`
   - variable `CLOUDFLARE_ACCOUNT_ID`
   - secret `SESSION_SIGNING_KEY` (a different value per environment)
   - variable `REALTIME_APP_ID` and secret `REALTIME_APP_TOKEN` (optional, enables calls)
6. Every push to `main` that passes CI deploys to `staging`. Publishing a GitHub release deploys to `production` after manual approval.

### Manual deployment

```bash
pnpm install --frozen-lockfile
pnpm build
cd packages/adapter-cloudflare
npx wrangler secret put SESSION_SIGNING_KEY --env staging
npx wrangler deploy --env staging --var REALTIME_APP_ID:<your-app-id>
```

## Running on your own server (Node.js adapter)

Requires Node.js 22.19 or newer and a reverse proxy with HTTPS (passkeys need a secure origin).

```bash
pnpm install --frozen-lockfile
pnpm build
cd packages/adapter-node
SESSION_SIGNING_KEY="$(openssl rand -base64 48)" PUBLIC_ORIGIN=https://chat.example.org \
  DATA_DIR=./data STATIC_DIR=../../apps/web/dist PORT=8788 node src/main.ts
```

Files may use up to 20 GB of disk space in total. Set `FILE_STORAGE_GB` to change that. A reverse proxy must let requests of at least 1 MB through.

Calls are not available with the Node.js adapter yet.

## Local development

```bash
pnpm install
cp packages/adapter-cloudflare/.dev.vars.example packages/adapter-cloudflare/.dev.vars
pnpm dev
```

The app is then served at `http://localhost:8787`.

## License

Copyright (C) 2026 The Exedra contributors

Exedra is free software under the [GNU Affero General Public License, version 3](LICENSE) only (`AGPL-3.0-only`). Anyone who runs a modified version for others over a network must offer them its source code.
