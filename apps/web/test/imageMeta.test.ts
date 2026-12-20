import { describe, expect, it } from 'vitest'
import { imageType, withoutMetadata } from '../src/lib/imageMeta.ts'

const text = (s: string) => [...s].map((c) => c.charCodeAt(0))
const be16 = (n: number) => [n >> 8, n & 255]
const be32 = (n: number) => [...be16(n >>> 16), ...be16(n & 0xffff)]
const le32 = (n: number) => be32(n).reverse()
const segment = (marker: number, data: number[]) => [
  0xff,
  marker,
  ...be16(data.length + 2),
  ...data,
]
const includes = (bytes: Uint8Array, s: string) => String.fromCharCode(...bytes).includes(s)

/** EXIF data with an orientation and a text that stands for the place. */
const exif = (orientation: number) =>
  segment(0xe1, [
    ...text('Exif\0\0MM'),
    ...[0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0],
    ...text('GPS-SECRET'),
  ])

describe('image metadata', () => {
  it('leaves a JPEG only its picture, colours and orientation', () => {
    const pixels = [1, 2, 0xff, 0x00, 3, 0xff, 0xd0, 4]
    const scan = [...segment(0xda, [1, 1, 0, 0, 63, 0]), ...pixels]
    const icc = segment(0xe2, [...text('ICC_PROFILE\0'), 1, 1, 9])
    const table = segment(0xdb, [0, 5, 5])
    const make = (orientation: number) =>
      new Uint8Array([
        ...[0xff, 0xd8],
        ...segment(0xe0, text('JFIF\0')),
        ...exif(orientation),
        ...segment(0xe1, text('http://ns.adobe.com/xap/1.0/\0XMP-SECRET')),
        ...segment(0xe2, text('MPF\0MPF-SECRET')),
        ...icc,
        ...segment(0xfe, text('COMMENT-SECRET')),
        ...table,
        ...scan,
        ...scan,
        ...[0xff, 0xd9],
        ...text('TRAILER-SECRET'),
      ])
    const clean = withoutMetadata(make(1), 'image/jpeg')
    expect([...clean]).toEqual([
      ...[0xff, 0xd8],
      ...segment(0xe0, text('JFIF\0')),
      ...icc,
      ...table,
      ...scan,
      ...scan,
      ...[0xff, 0xd9],
    ])
    const turned = withoutMetadata(make(6), 'image/jpeg')
    expect(includes(turned, 'SECRET')).toBe(false)
    expect(includes(turned, 'Exif')).toBe(true)
    // Cleaning again keeps the orientation, so the new EXIF data is valid.
    expect(withoutMetadata(turned, 'image/jpeg')).toEqual(turned)
    expect(() => withoutMetadata(make(1).subarray(0, 60), 'image/jpeg')).toThrow()
  })

  it('removes texts, times and EXIF data from PNG and WebP', () => {
    const chunk = (type: string, data: number[]) => [
      ...be32(data.length),
      ...text(type),
      ...data,
      ...[0, 0, 0, 0],
    ]
    const signature = [0x89, ...text('PNG\r\n\x1a\n')]
    const png = new Uint8Array([
      ...signature,
      ...chunk('IHDR', [1]),
      ...chunk('tEXt', text('SECRET')),
      ...chunk('eXIf', text('SECRET')),
      ...chunk('IDAT', [2]),
      ...chunk('IEND', []),
      ...text('SECRET'),
    ])
    expect(imageType(png)).toBe('image/png')
    expect([...withoutMetadata(png, 'image/png')]).toEqual([
      ...signature,
      ...chunk('IHDR', [1]),
      ...chunk('IDAT', [2]),
      ...chunk('IEND', []),
    ])

    const riff = (parts: number[]) => [
      ...text('RIFF'),
      ...le32(parts.length + 4),
      ...text('WEBP'),
      ...parts,
    ]
    const part = (type: string, data: number[]) => [
      ...text(type),
      ...le32(data.length),
      ...data,
      ...(data.length % 2 ? [0] : []),
    ]
    const size = [0, 0, 0, 9, 0, 0, 9, 0, 0]
    const webp = new Uint8Array(
      riff([
        ...part('VP8X', [0x1c, ...size]),
        ...part('VP8 ', [1, 2, 3]),
        ...part('EXIF', text('SECRET!')),
        ...part('XMP ', text('SECRET')),
      ]),
    )
    expect(imageType(webp)).toBe('image/webp')
    expect([...withoutMetadata(webp, 'image/webp')]).toEqual(
      riff([...part('VP8X', [0x10, ...size]), ...part('VP8 ', [1, 2, 3])]),
    )
  })

  it('does not take other files for images', () => {
    expect(imageType(new Uint8Array(text('<svg onload=x>')))).toBeNull()
    expect(imageType(new Uint8Array(0))).toBeNull()
  })
})
