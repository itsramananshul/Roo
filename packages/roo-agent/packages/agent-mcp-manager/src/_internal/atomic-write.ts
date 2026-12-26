import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { BrokenConfigLinkError, ConfigNotWritableError } from '../errors'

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
  const target = await resolveLinks(file)
  const mode = await fsp.stat(target).then(
    (info) => info.mode & 0o777,
    () => NEW_FILE_MODE,
  )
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
      throw new ConfigNotWritableError(file, target, { cause: err })
    }
    throw err
  }
}

/** Where `file` leads, also when the last link points at a missing file. */
async function resolveLinks(file: string): Promise<string> {
  try {
    return await fsp.realpath(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const next = await fsp.readlink(file).catch(() => undefined)
  if (next === undefined) return file
  if (path.isAbsolute(next)) return resolveLinks(await settle(next, file))
  const dir = await fsp.realpath(path.dirname(file))
  return resolveLinks(await settle(`${dir}${path.sep}${next}`, file))
}

/**
 * `target` with its folder resolved by the system. Working ".." out from the
 * text (`path.resolve`) goes wrong when the part before it is a link.
 */
async function settle(target: string, link: string): Promise<string> {
  const dir = await fsp.realpath(path.dirname(target)).catch(() => undefined)
  if (dir) return path.join(dir, path.basename(target))
  // The folder is missing: it can be created, but not stepped back out of.
  if (target.split(/[\\/]/).includes('..')) {
    throw new BrokenConfigLinkError(link, target)
  }
  return target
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
