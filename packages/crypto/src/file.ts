import {
  FILE_CHUNK_BYTES,
  type FileRef,
  fileChunkCount,
  fromBase64Url,
  toBase64Url,
} from '@exedra/protocol'
import { CryptoFormatError, context, open, randomKey, seal } from './primitives.ts'

/*
 * Every file has a random key of its own, which travels inside the encrypted message. The file
 * is padded, cut into chunks and each chunk is sealed for its place in this very file.
 */

/** Version byte, nonce and tag that `seal` adds to each chunk. */
const OVERHEAD = 29
const CONTENT_PER_CHUNK = FILE_CHUNK_BYTES - OVERHEAD
const MIN_PADDED = 1024

export interface FileContext {
  spaceId: string
  channelId: string
}

/**
 * Padmé padding: rounds a size up so that only a few of its leading bits show. It costs at most
 * 12 percent, and far less for large files, but files can no longer be told by their exact size.
 */
export function paddedSize(size: number): number {
  if (size <= MIN_PADDED) return MIN_PADDED
  const exponent = Math.floor(Math.log2(size))
  const keep = Math.floor(Math.log2(exponent)) + 1
  const step = 2 ** (exponent - keep)
  return Math.ceil(size / step) * step
}

/** Size of the stored file: padded content plus what encryption adds to every chunk. */
export function sealedFileSize(size: number): number {
  const padded = paddedSize(size)
  return padded + Math.ceil(padded / CONTENT_PER_CHUNK) * OVERHEAD
}

async function fileHash(content: Uint8Array): Promise<string> {
  return toBase64Url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', content as Uint8Array<ArrayBuffer>)),
  )
}

function chunkAad(c: FileContext, id: string, n: number, count: number): Uint8Array {
  return context('exedra file v2', c.spaceId, c.channelId, id, n, count)
}

export async function createFileRef(id: string, content: Uint8Array): Promise<FileRef> {
  return { id, key: randomKey(), hash: await fileHash(content), size: content.length }
}

export function sealFileChunk(c: FileContext, ref: FileRef, content: Uint8Array, n: number) {
  const padded = paddedSize(ref.size)
  const start = n * CONTENT_PER_CHUNK
  const chunk = new Uint8Array(Math.min(CONTENT_PER_CHUNK, padded - start))
  chunk.set(content.subarray(start, start + chunk.length))
  const count = fileChunkCount(sealedFileSize(ref.size))
  return seal(fromBase64Url(ref.key), chunkAad(c, ref.id, n, count), chunk)
}

/** Fetches, opens and checks a whole file. */
export async function openFile(
  c: FileContext,
  ref: FileRef,
  fetchChunk: (n: number) => Promise<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = fromBase64Url(ref.key)
  const count = fileChunkCount(sealedFileSize(ref.size))
  const content = new Uint8Array(ref.size)
  for (let n = 0; n < count; n++) {
    const chunk = await open(key, chunkAad(c, ref.id, n, count), await fetchChunk(n))
    const start = n * CONTENT_PER_CHUNK
    content.set(chunk.subarray(0, Math.max(0, ref.size - start)), Math.min(start, ref.size))
  }
  if ((await fileHash(content)) !== ref.hash) throw new CryptoFormatError('file does not match')
  return content
}
