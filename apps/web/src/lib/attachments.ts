import { type Attachment, LIMITS } from '@exedra/protocol'
import { type ImageType, imageType, withoutMetadata } from './imageMeta.ts'

const PREVIEW_EDGE = 960
/** Smaller images, and animations up to a larger size, are shown as they are. */
const PREVIEW_FROM = 300_000
const PREVIEW_FROM_ANIMATED = 3_000_000

const SHOWN_TYPES: string[] = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
] satisfies ImageType[]

/** A file that is ready to be encrypted. */
export interface PreparedFile {
  name: string
  type: string
  content: Uint8Array
  width?: number
  height?: number
  preview?: { type: string; content: Uint8Array }
}

export type FileProblem = 'tooLarge' | 'unreadable'

export class FileError extends Error {
  readonly problem: FileProblem
  readonly fileName: string

  constructor(problem: FileProblem, fileName: string) {
    super(problem)
    this.name = 'FileError'
    this.problem = problem
    this.fileName = fileName
  }
}

/** Whether the app shows this attachment as a picture. Anything else can only be saved. */
export function isPicture(file: Pick<Attachment, 'type'>): boolean {
  return SHOWN_TYPES.includes(file.type)
}

/** Drops characters that could disguise a name, such as ones that reverse the text direction. */
export function cleanFileName(name: string): string {
  const clean = name
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/[/\\]/g, '_')
    .trim()
  if (clean.length <= 200) return clean || 'file'
  const dot = clean.lastIndexOf('.')
  const ending = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : ''
  return clean.slice(0, 200 - ending.length) + ending
}

async function encodeCanvas(
  image: ImageBitmap,
  scale: number,
): Promise<{ type: string; content: Uint8Array }> {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.width * scale))
  canvas.height = Math.max(1, Math.round(image.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no canvas')
  const encode = (type: string) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.82))
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  let blob = await encode('image/webp')
  if (blob?.type !== 'image/webp') {
    // Not every browser writes WebP, and JPEG has no transparency.
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    blob = await encode('image/jpeg')
  }
  if (!blob) throw new Error('could not encode image')
  return { type: blob.type, content: new Uint8Array(await blob.arrayBuffer()) }
}

/** Reads a chosen file. Images lose their metadata, and large ones get a preview. */
export async function prepareFile(file: File): Promise<PreparedFile> {
  const name = cleanFileName(file.name)
  if (file.size > LIMITS.fileBytes) throw new FileError('tooLarge', name)
  let content: Uint8Array
  try {
    content = new Uint8Array(await file.arrayBuffer())
  } catch {
    throw new FileError('unreadable', name)
  }
  const plain = { name, type: file.type.slice(0, 100), content }
  const type = imageType(content)
  // A damaged or mislabelled image must not be shown as one.
  const asFile = { ...plain, type: isPicture(plain) ? '' : plain.type }
  if (!type) return asFile

  let image: ImageBitmap
  try {
    image = await createImageBitmap(new Blob([content as Uint8Array<ArrayBuffer>], { type }))
  } catch {
    return asFile
  }
  try {
    let picture: { name: string; type: string; content: Uint8Array }
    try {
      picture = { name, type, content: withoutMetadata(content, type) }
    } catch {
      const encoded = await encodeCanvas(image, 1)
      const ending = encoded.type === 'image/webp' ? '.webp' : '.jpg'
      picture = { name: name.replace(/\.[^.]*$/, '') + ending, ...encoded }
    }
    const prepared: PreparedFile = { ...picture, width: image.width, height: image.height }
    const limit = picture.type === 'image/gif' ? PREVIEW_FROM_ANIMATED : PREVIEW_FROM
    if (picture.content.length > limit) {
      const scale = Math.min(1, PREVIEW_EDGE / Math.max(image.width, image.height))
      const preview = await encodeCanvas(image, scale)
      if (preview.content.length < picture.content.length / 2) prepared.preview = preview
    }
    return prepared
  } finally {
    image.close()
  }
}

// ---------- Opened files ----------

const CACHE_BYTES = 150 * 1024 * 1024
const PARALLEL_DOWNLOADS = 3

/** Keeps files that were opened lately in memory and limits how many load at once. */
export class FileCache {
  private readonly files = new Map<string, { content: Promise<Uint8Array>; size: number }>()
  private readonly waiting: (() => void)[] = []
  private running = 0

  add(id: string, content: Uint8Array): void {
    this.files.set(id, { content: Promise.resolve(content), size: content.length })
    this.trim()
  }

  get(id: string, size: number, load: () => Promise<Uint8Array>): Promise<Uint8Array> {
    const known = this.files.get(id)
    if (known) {
      this.files.delete(id)
      this.files.set(id, known)
      return known.content
    }
    const content = this.queued(load)
    this.files.set(id, { content, size })
    content.catch(() => this.files.delete(id))
    this.trim()
    return content
  }

  private async queued<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= PARALLEL_DOWNLOADS) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    } else {
      this.running++
    }
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.running--
    }
  }

  private trim(): void {
    let total = 0
    for (const { size } of this.files.values()) total += size
    for (const [id, { size }] of this.files) {
      if (total <= CACHE_BYTES || this.files.size === 1) return
      this.files.delete(id)
      total -= size
    }
  }
}

/** Hands a file to the browser's downloads, never to a page that could run it. */
export function saveFile(name: string, content: Uint8Array): void {
  const blob = new Blob([content as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = cleanFileName(name)
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
