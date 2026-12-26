/**
 * Keeps the encoding a file already has. The model reads every file as text,
 * with a replacement character (a gap) for each byte that could not be read;
 * writing those back would destroy the letters for good.
 */
import { isAscii, isUtf8 } from 'node:buffer'
import { open, readFile, stat } from 'node:fs/promises'
import { withoutLinks } from './no-links'

const BYTE_ORDER_MARK = '\uFEFF'
const GAP = '\uFFFD'

type Utf16 = 'utf-16le' | 'utf-16be'

function markedUtf16(bytes: Uint8Array): Utf16 | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return null
}

/**
 * UTF-16 without a mark has a zero byte in every Latin letter. That is valid
 * UTF-8 too, so this has to be asked first.
 */
function hasEarlyZero(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 4).includes(0)
}

/** What the file is, for the model, or null for UTF-8 text. */
export function describeOtherEncoding(bytes: Uint8Array): string | null {
  if (markedUtf16(bytes)) return 'a UTF-16 text file'
  if (hasEarlyZero(bytes)) return 'UTF-16 text or a binary file'
  if (isUtf8(bytes)) return null
  return 'text in an older encoding (such as Windows-1252, old Mac or DOS)'
}

export interface EncodedText {
  bytes: Buffer
  /** Tells the model about an encoding that was kept; empty for UTF-8. */
  note: string
}

/**
 * `content` as bytes to write or append to the file at `path`: in UTF-16 or
 * with a byte-order mark if the file has that, else in UTF-8. Throws when the
 * result would lose letters of the file; `shownPath` names it in the message.
 * Links are refused as in no-links.ts, unless `followLinks` (full access).
 */
export async function encodeForFile(
  path: string,
  content: string,
  options: { append?: boolean; followLinks?: boolean; shownPath: string },
): Promise<EncodedText> {
  const flag = options.followLinks ? 'r' : withoutLinks('r')
  const start = await readStart(path, flag)
  const utf16 = markedUtf16(start)
  if (options.append) {
    if (utf16) return encodeUtf16(content, utf16)
    if (hasEarlyZero(start)) {
      throw new Error(
        `${options.shownPath} is UTF-16 text or a binary file, so nothing was written: text added to it would be unreadable. Write a new file instead, which is saved as UTF-8.`,
      )
    }
    const bytes = Buffer.from(content, 'utf-8')
    if (
      start.length > 0 &&
      !isAscii(bytes) &&
      !isUtf8(await readFile(path, { flag }))
    ) {
      throw new Error(
        `${options.shownPath} is not UTF-8 text, so nothing was written: accents and symbols added to it would be unreadable. Append plain letters only, or write a new file, which is saved as UTF-8.`,
      )
    }
    return { bytes, note: '' }
  }

  if (content.includes(GAP) && start.length > 0) {
    const old = await readFile(path, { flag })
    if (!isIntact(old, utf16)) {
      throw new Error(
        `${options.shownPath} is ${describeOtherEncoding(old)}, and this content has "${GAP}" where its letters could not be read. Writing it would destroy them, so nothing was written. Write a new copy under another name instead, which is saved as UTF-8.`,
      )
    }
  }
  const isMarked = start[0] === 0xef && start[1] === 0xbb && start[2] === 0xbf
  const marked =
    (utf16 || isMarked) && !content.startsWith(BYTE_ORDER_MARK)
      ? BYTE_ORDER_MARK + content
      : content
  if (utf16) return encodeUtf16(marked, utf16)
  return { bytes: Buffer.from(marked, 'utf-8'), note: '' }
}

function encodeUtf16(content: string, encoding: Utf16): EncodedText {
  const bytes = Buffer.from(content, 'utf16le')
  return {
    bytes: encoding === 'utf-16be' ? bytes.swap16() : bytes,
    note: ' (kept as UTF-16)',
  }
}

/** Whether every character of the file can be read. */
function isIntact(bytes: Uint8Array, utf16: Utf16 | null): boolean {
  if (!utf16) return isUtf8(bytes)
  try {
    new TextDecoder(utf16, { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

/** The first bytes of a file; none for a new or unreadable one. */
async function readStart(
  path: string,
  flag: string | number,
): Promise<Uint8Array> {
  const none = new Uint8Array()
  // Opening a pipe would wait for its other end.
  const isFile = await stat(path).then(
    (info) => info.isFile(),
    () => false,
  )
  if (!isFile) return none
  const file = await open(path, flag).catch(() => null)
  if (!file) return none
  try {
    const { buffer, bytesRead } = await file.read(new Uint8Array(4), 0, 4, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}
