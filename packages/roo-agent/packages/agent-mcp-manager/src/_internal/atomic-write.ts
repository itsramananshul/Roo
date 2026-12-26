import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { BrokenConfigLinkError, ConfigNotWritableError } from '../errors'
import { isUtf8Text } from './config-encoding'

const NEW_FILE_MODE = 0o600

/** On Windows these also mean another program has the file open. */
const READ_ONLY_CODES = new Set(
  process.platform === 'win32' ? ['EROFS'] : ['EACCES', 'EPERM', 'EROFS'],
)

/**
 * Write `data` to `file` via a sibling temp file + rename. Creates the
 * parent directory if needed. The rename is atomic on POSIX
 * filesystems; cross-platform "good enough" elsewhere.
 *
 * An existing file keeps its permissions (agent configs can hold keys and
 * are often private to the user), and a symlinked one is written through.
 * A new file is private to the user.
 * A read-only one fails with an error that names it.
 */
export async function atomicWriteFile(
  file: string,
  data: string,
): Promise<void> {
  const target = await refuseReadOnly(file)
  const existing = await fsp.stat(target).catch(() => undefined)
  const mode = existing ? existing.mode & 0o777 : NEW_FILE_MODE
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(tmp, data, { encoding: 'utf8', mode })
    // The mode above is narrowed by the umask.
    await fsp.chmod(tmp, mode)
    await fsp.rename(tmp, target)
  } catch (err) {
    // Best-effort cleanup of the temp file on failure.
    try {
      await fsp.unlink(tmp)
    } catch {
      // ignore
    }
    if (READ_ONLY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) {
      throw await notWritable(file, target, true, err)
    }
    throw err
  }
}

/**
 * Throws when `file`, or the folder it is in, is read-only. Returns where the
 * file leads. Anything else that is wrong shows when it is written.
 */
export async function refuseReadOnly(file: string): Promise<string> {
  const target = await resolveLinks(file)
  // Writing replaces the file, which a read-only one would not stop.
  for (const place of [target, path.dirname(target)]) {
    await fsp.access(place, fsp.constants.W_OK).catch(async (cause) => {
      if (!['EACCES', 'EPERM', 'EROFS'].includes(cause.code)) return
      throw await notWritable(file, target, place !== target, cause)
    })
  }
  return target
}

async function notWritable(
  file: string,
  target: string,
  isFolder: boolean,
  cause: unknown,
): Promise<ConfigNotWritableError> {
  const info = await fsp.lstat(file).catch(() => undefined)
  const isLink = info?.isSymbolicLink() ?? false
  return new ConfigNotWritableError(
    file,
    { target, isLink, isFolder },
    { cause },
  )
}

/**
 * Where `file` leads. A link to a missing file is refused: that file may be on
 * a drive that is not connected, and must be neither replaced nor made anew.
 */
async function resolveLinks(file: string): Promise<string> {
  try {
    return await fsp.realpath(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  await refuseMissingTarget(file)
  return file
}

/**
 * Throws when the missing `file` is behind a link, its own or one of a folder
 * above it, that leads nowhere.
 */
export async function refuseMissingTarget(file: string): Promise<void> {
  // The nearest thing that is there: a link to nothing, or a real folder.
  let nearest = file
  while (!(await fsp.lstat(nearest).catch(() => undefined))) {
    if (nearest === path.dirname(nearest)) return
    nearest = path.dirname(nearest)
  }
  if (await fsp.stat(nearest).catch(() => undefined)) return
  const target = await fsp.readlink(nearest).catch(() => undefined)
  if (target !== undefined) {
    throw new BrokenConfigLinkError(file, nearest, target)
  }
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
): Promise<{ content: string; exists: boolean; notUtf8?: true }> {
  try {
    const bytes = await fsp.readFile(file)
    const content = bytes.toString('utf8')
    return isUtf8Text(bytes)
      ? { content, exists: true }
      : { content, exists: true, notUtf8: true }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { content: '', exists: false }
    }
    throw err
  }
}
