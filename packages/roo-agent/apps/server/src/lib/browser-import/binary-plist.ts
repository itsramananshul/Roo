/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A small reader for Apple binary property lists ("bplist00"), enough for
 * Safari's Bookmarks.plist. Values decode to plain JS: dicts to objects,
 * arrays to arrays, strings, numbers, booleans, dates to Date and data to
 * Uint8Array. Every offset is bounds-checked and nesting is capped, so a
 * damaged or hostile file fails with an error instead of looping.
 */

export type PlistValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Date
  | Uint8Array
  | PlistValue[]
  | { [key: string]: PlistValue }

const MAGIC = 'bplist00'
const TRAILER_SIZE = 32
const MAX_DEPTH = 128
const MAX_READS = 1_000_000
/** Seconds from 1970-01-01 to Apple's reference date, 2001-01-01. */
const APPLE_EPOCH_SECONDS = 978_307_200

export class PlistFormatError extends Error {}

export function isBinaryPlist(bytes: Uint8Array): boolean {
  return (
    bytes.length >= MAGIC.length &&
    new TextDecoder('latin1').decode(bytes.subarray(0, MAGIC.length)) === MAGIC
  )
}

export function parseBinaryPlist(bytes: Uint8Array): PlistValue {
  if (!isBinaryPlist(bytes) || bytes.length < MAGIC.length + TRAILER_SIZE) {
    throw new PlistFormatError('Not a binary property list')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const trailer = bytes.length - TRAILER_SIZE
  const offsetSize = view.getUint8(trailer + 6)
  const refSize = view.getUint8(trailer + 7)
  const objectCount = Number(view.getBigUint64(trailer + 8))
  const topObject = Number(view.getBigUint64(trailer + 16))
  const offsetTable = Number(view.getBigUint64(trailer + 24))

  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 8 ||
    topObject >= objectCount ||
    offsetTable + objectCount * offsetSize > trailer
  ) {
    throw new PlistFormatError('Damaged property list trailer')
  }

  const readUInt = (at: number, size: number): number => {
    if (at < 0 || at + size > trailer) {
      throw new PlistFormatError('Property list offset out of range')
    }
    let value = 0
    for (let i = 0; i < size; i++) value = value * 256 + view.getUint8(at + i)
    return value
  }

  const objectOffset = (ref: number): number => {
    if (ref >= objectCount) throw new PlistFormatError('Bad object reference')
    return readUInt(offsetTable + ref * offsetSize, offsetSize)
  }

  /** Reads a count nibble, or the int object that follows when it is 0xF. */
  const readLength = (at: number, nibble: number): [number, number] => {
    if (nibble !== 0xf) return [nibble, at + 1]
    const marker = readUInt(at + 1, 1)
    if (marker >> 4 !== 0x1) throw new PlistFormatError('Bad length marker')
    const size = 1 << (marker & 0xf)
    return [readUInt(at + 2, size), at + 2 + size]
  }

  const bytesAt = (at: number, length: number): Uint8Array => {
    if (at + length > trailer) {
      throw new PlistFormatError('Property list value out of range')
    }
    return bytes.subarray(at, at + length)
  }

  /** Integers (0x1), reals (0x2) and dates (0x3). */
  const readNumber = (type: number, info: number, at: number): PlistValue => {
    const size = type === 0x3 ? 8 : 1 << info
    if (size > 8) throw new PlistFormatError('Number too large')
    bytesAt(at + 1, size)
    if (type === 0x1) {
      if (size < 8) return readUInt(at + 1, size)
      const value = view.getBigInt64(at + 1)
      return Number.isSafeInteger(Number(value)) ? Number(value) : value
    }
    let real: number
    if (size === 8) real = view.getFloat64(at + 1)
    else if (size === 4) real = view.getFloat32(at + 1)
    else throw new PlistFormatError('Unsupported real size')
    return type === 0x3 ? new Date((real + APPLE_EPOCH_SECONDS) * 1000) : real
  }

  // Shared references could make a small file expand exponentially; cap
  // the total number of objects decoded.
  let reads = 0

  const read = (ref: number, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new PlistFormatError('Property list too deep')
    if (++reads > MAX_READS)
      throw new PlistFormatError('Property list too large')
    const at = objectOffset(ref)
    const marker = readUInt(at, 1)
    const type = marker >> 4
    const info = marker & 0xf

    switch (type) {
      case 0x0:
        if (info === 0x8) return false
        if (info === 0x9) return true
        return null
      case 0x1:
      case 0x2:
      case 0x3:
        return readNumber(type, info, at)
      case 0x4: {
        const [length, start] = readLength(at, info)
        return bytesAt(start, length).slice()
      }
      case 0x5: {
        const [length, start] = readLength(at, info)
        return new TextDecoder('latin1').decode(bytesAt(start, length))
      }
      case 0x6: {
        const [length, start] = readLength(at, info)
        return new TextDecoder('utf-16be').decode(bytesAt(start, length * 2))
      }
      case 0x8:
        return readUInt(at + 1, info + 1)
      case 0xa:
        return readArray(at, info, depth)
      case 0xd:
        return readDict(at, info, depth)
      default:
        throw new PlistFormatError(
          `Unsupported object type 0x${type.toString(16)}`,
        )
    }
  }

  const readArray = (at: number, info: number, depth: number) => {
    const [length, start] = readLength(at, info)
    const items: PlistValue[] = []
    for (let i = 0; i < length; i++) {
      items.push(read(readUInt(start + i * refSize, refSize), depth + 1))
    }
    return items
  }

  const readDict = (at: number, info: number, depth: number) => {
    const [length, start] = readLength(at, info)
    const dict: { [key: string]: PlistValue } = {}
    for (let i = 0; i < length; i++) {
      const key = read(readUInt(start + i * refSize, refSize), depth + 1)
      if (typeof key !== 'string') {
        throw new PlistFormatError('Dictionary key is not a string')
      }
      const valueRef = readUInt(start + (length + i) * refSize, refSize)
      dict[key] = read(valueRef, depth + 1)
    }
    return dict
  }

  return read(topObject, 0)
}
