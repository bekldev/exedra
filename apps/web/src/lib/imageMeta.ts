/*
 * Photos often say where and when they were taken and with which device. These functions drop
 * such data without touching the pixels, so the picture keeps its quality.
 */

export type ImageType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length))

/** Recognises the image types the app shows, by content instead of name. */
export function imageType(bytes: Uint8Array): ImageType | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (/^GIF8[79]a/.test(ascii(bytes, 0, 6))) return 'image/gif'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp'
  return null
}

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** The only part of a photo's EXIF data that is needed: how to turn it. */
function exifOrientation(segment: Uint8Array): number {
  if (ascii(segment, 4, 6) !== 'Exif\0\0') return 1
  const tiff = view(segment.subarray(10))
  const little = tiff.getUint16(0) === 0x4949
  const start = tiff.getUint32(4, little)
  const count = tiff.getUint16(start, little)
  for (let i = 0; i < count; i++) {
    const entry = start + 2 + i * 12
    if (tiff.getUint16(entry, little) === 0x0112) return tiff.getUint16(entry + 8, little)
  }
  return 1
}

function orientationSegment(orientation: number): Uint8Array {
  return new Uint8Array([
    ...[0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00],
    ...[0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01],
    ...[0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00],
    ...[0x00, 0x00, 0x00, 0x00],
  ])
}

function cleanJpeg(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const data = view(bytes)
  const parts: Uint8Array[] = []
  let orientation = 1
  let at = 2
  for (;;) {
    if (data.getUint8(at) !== 0xff) throw new Error('malformed JPEG')
    const marker = data.getUint8(at + 1)
    if (marker === 0xff) {
      at++
      continue
    }
    // Whatever follows the end of the image, such as a second photo or a video, is dropped.
    if (marker === 0xd9) break
    let end = at + 2 + data.getUint16(at + 2)
    const segment = bytes.subarray(at, end)
    if (segment.length < end - at) throw new Error('malformed JPEG')
    if (marker === 0xda) {
      // Compressed pixels follow, up to the next real marker.
      while (
        data.getUint8(end) !== 0xff ||
        data.getUint8(end + 1) === 0 ||
        (data.getUint8(end + 1) >= 0xd0 && data.getUint8(end + 1) <= 0xd7)
      ) {
        end++
      }
      parts.push(bytes.subarray(at, end))
    } else if (marker === 0xe1) {
      try {
        const found = exifOrientation(segment)
        if (found >= 2 && found <= 8) orientation = found
      } catch {
        // Unreadable EXIF data goes as well.
      }
    } else {
      const isApp = marker >= 0xe0 && marker <= 0xef
      const needed =
        marker === 0xe0 ||
        marker === 0xee ||
        (marker === 0xe2 && ascii(segment, 4, 11) === 'ICC_PROFILE')
      if (marker !== 0xfe && (!isApp || needed)) parts.push(segment)
    }
    at = end
  }
  const head = [bytes.subarray(0, 2)]
  if (orientation > 1) head.push(orientationSegment(orientation))
  return join([...head, ...parts, new Uint8Array([0xff, 0xd9])])
}

function cleanPng(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const data = view(bytes)
  const parts = [bytes.subarray(0, 8)]
  for (let at = 8; ;) {
    const end = at + 12 + data.getUint32(at)
    const type = ascii(bytes, at + 4, 4)
    if (end > bytes.length) throw new Error('malformed PNG')
    if (!['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'].includes(type)) {
      parts.push(bytes.subarray(at, end))
    }
    if (type === 'IEND') return join(parts)
    at = end
  }
}

function cleanWebp(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const data = view(bytes)
  const total = Math.min(bytes.length, 8 + data.getUint32(4, true))
  const parts = [bytes.slice(0, 12)]
  for (let at = 12; at + 8 <= total;) {
    const size = data.getUint32(at + 4, true)
    const end = at + 8 + size + (size % 2)
    if (at + 8 + size > total) throw new Error('malformed WebP')
    const type = ascii(bytes, at, 4)
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = bytes.slice(at, end)
      // The header chunk announces EXIF and XMP data with one bit each.
      if (type === 'VP8X') chunk[8]! &= ~0x0c
      parts.push(chunk)
    }
    at = end
  }
  const out = join(parts)
  view(out).setUint32(4, out.length - 8, true)
  return out
}

/** Removes place, time, device and other descriptions. Throws if the image is malformed. */
export function withoutMetadata(bytes: Uint8Array, type: ImageType): Uint8Array {
  switch (type) {
    case 'image/jpeg':
      return cleanJpeg(bytes)
    case 'image/png':
      return cleanPng(bytes)
    case 'image/webp':
      return cleanWebp(bytes)
    case 'image/gif':
      return bytes
  }
}
