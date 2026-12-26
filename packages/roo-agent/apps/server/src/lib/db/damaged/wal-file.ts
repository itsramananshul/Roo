/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Reads SQLite's write-ahead log (`-wal`) without SQLite.
 *
 * The newest chats live only in this file until SQLite copies them into the
 * main one. When a part of it is damaged, SQLite ignores everything from there
 * on. So does this: what lies behind the damage can be the lost end of the log
 * or old pages that were replaced long ago, and nothing tells the two apart.
 *
 * Format: https://www.sqlite.org/fileformat2.html#the_write_ahead_log
 */

import { existsSync, readFileSync } from 'node:fs'

const WAL_HEADER_BYTES = 32
const FRAME_HEADER_BYTES = 24
/** The magic number without its last bit, which gives the checksum byte order. */
const WAL_MAGIC = 0x377f0682

interface WalFrame {
  page: number
  /** Database size in pages when this frame ends a transaction, otherwise 0. */
  commitPages: number
  /** The frame's checksum matches, so its page is what SQLite wrote. */
  good: boolean
  data: Uint8Array
  id: string
}

export interface WalContent {
  pageSize: number
  /** The newest copy of each page, exactly as SQLite would use it. */
  pages: Map<number, Uint8Array>
  /** Database size in pages after the last finished transaction. */
  pageCount: number
  /**
   * Pages written behind the first damaged part. The main file can hold them
   * already, and they are then newer than everything around them.
   */
  pagesBehindDamage: Set<number>
  /** True when a finished transaction lies behind the damaged part. */
  losesTransactions: boolean
  /** Names the end of this log; another end has another name. */
  endId: string
}

/**
 * Reads the log next to a database. Null when there is none, or when it holds
 * nothing SQLite would call a log. `fallbackPageSize` is used when the log's
 * own header is damaged.
 */
export function readWal(
  walPath: string,
  fallbackPageSize: number,
): WalContent | null {
  if (!existsSync(walPath)) return null
  const file = readFileSync(walPath)
  if (file.length < WAL_HEADER_BYTES + FRAME_HEADER_BYTES) return null

  const magic = file.readUInt32BE(0)
  const magicOk = (magic & ~1) >>> 0 === WAL_MAGIC
  const bigEndian = magicOk && (magic & 1) === 1
  const storedPageSize = file.readUInt32BE(8)
  const headerOk =
    magicOk &&
    isPageSize(storedPageSize) &&
    sumMatches(checksum(file.subarray(0, 24), bigEndian, [0, 0]), file, 24)
  const pageSize = headerOk ? storedPageSize : fallbackPageSize

  const frames = readFrames(file, { headerOk, bigEndian, pageSize })
  const firstBad = headerOk ? frames.findIndex((frame) => !frame.good) : 0
  const usable = firstBad < 0 ? frames.length : firstBad
  const ignored = frames.slice(usable)
  return {
    pageSize,
    ...committedPages(frames.slice(0, usable)),
    pagesBehindDamage: new Set(ignored.map((frame) => frame.page)),
    losesTransactions: ignored.some(
      (frame) => frame.good && frame.commitPages > 0,
    ),
    endId: frames.at(-1)?.id ?? '',
  }
}

export function isPageSize(value: number): boolean {
  return value >= 512 && value <= 65536 && (value & (value - 1)) === 0
}

/**
 * The frames of the current run of the log. SQLite reuses the file from the
 * start with a new salt, so frames with another salt at the end are leftovers
 * that were already copied to the database.
 */
function readFrames(
  file: Buffer,
  header: { headerOk: boolean; bigEndian: boolean; pageSize: number },
): WalFrame[] {
  const { headerOk, bigEndian, pageSize } = header
  const frameBytes = FRAME_HEADER_BYTES + pageSize
  const count = Math.floor((file.length - WAL_HEADER_BYTES) / frameBytes)
  const start = (index: number) => WAL_HEADER_BYTES + index * frameBytes
  if (count === 0) return []

  const saltAt = headerOk ? 16 : start(0) + 8
  const salt = file.subarray(saltAt, saltAt + 8)
  const sameRun = (index: number) =>
    salt.equals(file.subarray(start(index) + 8, start(index) + 16))
  let last = count - 1
  while (last >= 0 && !sameRun(last)) last -= 1

  const frames: WalFrame[] = []
  // Each checksum continues from the one before it. Using the stored value of
  // the previous frame lets the chain pick up again behind a damaged frame.
  let previous = readSum(file, 24)
  for (let index = 0; index <= last; index += 1) {
    const at = start(index)
    const data = file.subarray(at + FRAME_HEADER_BYTES, at + frameBytes)
    const sum = checksum(
      data,
      bigEndian,
      checksum(file.subarray(at, at + 8), bigEndian, previous),
    )
    frames.push({
      page: file.readUInt32BE(at),
      commitPages: file.readUInt32BE(at + 4),
      good: sameRun(index) && sumMatches(sum, file, at + 16),
      data,
      id: file.toString('hex', at + 16, at + 20),
    })
    previous = readSum(file, at + 16)
  }
  return frames
}

/** Pages of finished transactions only; an unfinished one never happened. */
function committedPages(frames: WalFrame[]): {
  pages: Map<number, Uint8Array>
  pageCount: number
} {
  const pages = new Map<number, Uint8Array>()
  let pageCount = 0
  let open: WalFrame[] = []
  for (const frame of frames) {
    open.push(frame)
    if (frame.commitPages === 0) continue
    for (const done of open) pages.set(done.page, done.data)
    open = []
    pageCount = frame.commitPages
  }
  return { pages, pageCount }
}

type Sum = readonly [number, number]

function readSum(file: Buffer, at: number): Sum {
  return [file.readUInt32BE(at), file.readUInt32BE(at + 4)]
}

function sumMatches(sum: Sum, file: Buffer, at: number): boolean {
  const stored = readSum(file, at)
  return sum[0] === stored[0] && sum[1] === stored[1]
}

function checksum(bytes: Uint8Array, bigEndian: boolean, seed: Sum): Sum {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let [first, second] = seed
  for (let at = 0; at + 8 <= bytes.byteLength; at += 8) {
    first = (first + view.getUint32(at, !bigEndian) + second) >>> 0
    second = (second + view.getUint32(at + 4, !bigEndian) + first) >>> 0
  }
  return [first, second]
}
