import { isUtf8 } from 'node:buffer'
import * as fsp from 'node:fs/promises'
import { ConfigNotUtf8Error } from '../errors'

const BYTE_ORDER_MARK = '\uFEFF'

/** UTF-16 without a mark is valid UTF-8 with zero bytes. */
export function isUtf8Text(bytes: Buffer): boolean {
  return isUtf8(bytes) && !bytes.includes(0)
}

/**
 * `data` as it may be written over `file`: with the byte-order mark the file
 * has. Throws when the file is not UTF-8. It was read as if it were, so `data`
 * has lost letters of the user's own entries.
 */
export async function keepEncoding(
  file: string,
  data: string,
): Promise<string> {
  let bytes: Buffer
  try {
    bytes = await fsp.readFile(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return data
    throw err
  }
  if (!isUtf8Text(bytes)) throw new ConfigNotUtf8Error(file)
  const isMarked = bytes.toString('utf8', 0, 3) === BYTE_ORDER_MARK
  return isMarked && !data.startsWith(BYTE_ORDER_MARK)
    ? BYTE_ORDER_MARK + data
    : data
}
