import { isUtf8 } from 'node:buffer'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

/**
 * Write `data` to `file` via a sibling temp file + rename. Creates the
 * parent directory if needed. The rename is atomic on POSIX
 * filesystems; cross-platform "good enough" elsewhere.
 *
 * The file was read as UTF-8, so one in another encoding is left alone:
 * `data` would have lost its letters. A byte-order mark stays.
 */
export async function atomicWriteFile(
  file: string,
  data: string,
): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const mark = await byteOrderMark(file)
  const text = data.startsWith(mark) ? data : mark + data
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    await fsp.writeFile(tmp, text, 'utf8')
    await fsp.rename(tmp, file)
  } catch (err) {
    // Best-effort cleanup of the temp file on failure.
    try {
      await fsp.unlink(tmp)
    } catch {
      // ignore
    }
    throw err
  }
}

/** The mark at the start of a UTF-8 file, if any. Throws for other files. */
async function byteOrderMark(file: string): Promise<string> {
  let bytes: Buffer
  try {
    bytes = await fsp.readFile(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
  // UTF-16 without a mark is valid UTF-8 with zero bytes.
  if (!isUtf8(bytes) || bytes.includes(0)) {
    throw new Error(
      `${file} is not UTF-8 text, so it was not changed. Save it as UTF-8 and try again.`,
    )
  }
  return bytes.toString('utf8', 0, 3) === '\uFEFF' ? '\uFEFF' : ''
}

/**
 * Read a file's contents plus a flag saying whether the file existed on
 * disk. An empty file on disk still returns `exists: true`; only ENOENT
 * returns `exists: false`. Used by `readState` so `AgentFileState.exists`
 * matches the JSDoc contract instead of conflating "existed" with
 * "non-empty".
 */
export async function readFileWithExistence(
  file: string,
): Promise<{ content: string; exists: boolean }> {
  try {
    const content = await fsp.readFile(file, 'utf8')
    return { content, exists: true }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { content: '', exists: false }
    }
    throw err
  }
}
