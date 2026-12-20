import { describe, expect, it } from 'vitest'
import {
  FILE_CHUNK_BYTES,
  LIMITS,
  bytesEqual,
  fileChunkCount,
  fileChunkLength,
  randomId,
} from '@exedra/protocol'
import { createFileRef, openFile, paddedSize, sealFileChunk, sealedFileSize } from '../src/index.ts'

const place = { spaceId: randomId(), channelId: randomId() }

async function sealAll(content: Uint8Array, at = place) {
  const ref = await createFileRef(randomId(), content)
  const size = sealedFileSize(ref.size)
  const chunks: Uint8Array[] = []
  for (let n = 0; n < fileChunkCount(size); n++) {
    chunks.push(await sealFileChunk(at, ref, content, n))
    expect(chunks[n]!.length).toBe(fileChunkLength(size, n))
  }
  return { ref, chunks }
}

function sample(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, i) => (i * 31) % 251)
}

describe('encrypted files', () => {
  it('opens files of every size again', async () => {
    const edge = FILE_CHUNK_BYTES - 29
    for (const size of [0, 1, 1024, 5000, edge - 1, edge, edge + 1, 2 * edge, 2_500_000]) {
      const content = sample(size)
      const { ref, chunks } = await sealAll(content)
      const opened = await openFile(place, ref, async (n) => chunks[n]!)
      expect(opened.length).toBe(size)
      expect(bytesEqual(opened, content)).toBe(true)
    }
  })

  it('hides the exact size at little cost', () => {
    expect(paddedSize(0)).toBe(paddedSize(1000))
    expect(paddedSize(1_000_000)).toBe(paddedSize(1_010_000))
    for (let size = 1025; size <= LIMITS.fileBytes; size = Math.ceil(size * 1.37)) {
      const padded = paddedSize(size)
      expect(padded).toBeGreaterThanOrEqual(size)
      expect(padded).toBeLessThanOrEqual(size * 1.12)
    }
    expect(sealedFileSize(LIMITS.fileBytes)).toBeLessThanOrEqual(LIMITS.sealedFileBytes)
  })

  it('rejects swapped, moved and foreign chunks', async () => {
    const { ref, chunks } = await sealAll(sample(2_500_000))
    const swapped = [chunks[1]!, chunks[0]!, chunks[2]!]
    await expect(openFile(place, ref, async (n) => swapped[n]!)).rejects.toThrow()
    const elsewhere = { ...place, channelId: randomId() }
    await expect(openFile(elsewhere, ref, async (n) => chunks[n]!)).rejects.toThrow()
    // Someone who knows the key still cannot replace the file the author signed for.
    const other = sample(2_500_000).reverse()
    const forged = await Promise.all(chunks.map((_, n) => sealFileChunk(place, ref, other, n)))
    await expect(openFile(place, ref, async (n) => forged[n]!)).rejects.toThrow('does not match')
  })
})
