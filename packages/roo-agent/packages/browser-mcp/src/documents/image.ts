/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Image dimensions read from file headers. Decoding a whole image just to
 * learn its size would cost a full decode per file, and the pure-JS decoders
 * do not cover WebP or HEIC; the headers are enough for all of them.
 */

export interface ImageDimensions {
  width: number
  height: number
}

type HeaderReader = (
  view: DataView,
  at: (offset: number) => number,
) => ImageDimensions | undefined

/** PNG: IHDR is always the first chunk. */
const readPng: HeaderReader = (view, at) =>
  at(0) === 0x89 && at(1) === 0x50 && view.byteLength >= 24
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : undefined

/** GIF: logical screen descriptor. */
const readGif: HeaderReader = (view, at) =>
  at(0) === 0x47 && at(1) === 0x49 && view.byteLength >= 10
    ? { width: view.getUint16(6, true), height: view.getUint16(8, true) }
    : undefined

/** BMP: BITMAPINFOHEADER; height is negative for top-down bitmaps. */
const readBmp: HeaderReader = (view, at) =>
  at(0) === 0x42 && at(1) === 0x4d && view.byteLength >= 26
    ? {
        width: Math.abs(view.getInt32(18, true)),
        height: Math.abs(view.getInt32(22, true)),
      }
    : undefined

/** WebP: VP8 (lossy), VP8L (lossless) or VP8X (extended). */
const readWebp: HeaderReader = (view, at) => {
  if (at(0) !== 0x52 || at(8) !== 0x57 || view.byteLength < 30) {
    return undefined
  }
  const chunk = String.fromCharCode(at(12), at(13), at(14), at(15))
  if (chunk === 'VP8 ') {
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    }
  }
  if (chunk === 'VP8L') {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    return {
      width: 1 + (at(24) | (at(25) << 8) | (at(26) << 16)),
      height: 1 + (at(27) | (at(28) << 8) | (at(29) << 16)),
    }
  }
  return undefined
}

/** JPEG: walk segments to the first start-of-frame marker. */
const readJpeg: HeaderReader = (view, at) => {
  if (at(0) !== 0xff || at(1) !== 0xd8) return undefined
  let offset = 2
  while (offset + 9 < view.byteLength) {
    if (at(offset) !== 0xff) {
      offset += 1
      continue
    }
    const marker = at(offset + 1)
    const isFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    if (isFrame) {
      return {
        height: view.getUint16(offset + 5),
        width: view.getUint16(offset + 7),
      }
    }
    offset += 2 + view.getUint16(offset + 2)
  }
  return undefined
}

/** TIFF: walk the first IFD for ImageWidth (256) and ImageLength (257). */
const readTiff: HeaderReader = (view, at) => {
  const little = at(0) === 0x49 && at(1) === 0x49
  const big = at(0) === 0x4d && at(1) === 0x4d
  if ((!little && !big) || view.byteLength < 8) return undefined
  const ifd = view.getUint32(4, little)
  const count = view.getUint16(ifd, little)
  let width: number | undefined
  let height: number | undefined
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12
    const tag = view.getUint16(entry, little)
    const short = view.getUint16(entry + 2, little) === 3
    const value = short
      ? view.getUint16(entry + 8, little)
      : view.getUint32(entry + 8, little)
    if (tag === 256) width = value
    if (tag === 257) height = value
  }
  return width && height ? { width, height } : undefined
}

const READERS: readonly HeaderReader[] = [
  readPng,
  readGif,
  readBmp,
  readWebp,
  readJpeg,
  readTiff,
]

/** Width and height from a PNG, JPEG, GIF, WebP, BMP or TIFF header; undefined if unrecognized. */
export function readImageDimensions(
  bytes: Uint8Array,
): ImageDimensions | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const at = (offset: number) => bytes[offset] ?? 0
  for (const read of READERS) {
    try {
      const dimensions = read(view, at)
      if (dimensions) return dimensions
    } catch {
      // A truncated header is reported as unknown dimensions, not an error.
      return undefined
    }
  }
  return undefined
}
