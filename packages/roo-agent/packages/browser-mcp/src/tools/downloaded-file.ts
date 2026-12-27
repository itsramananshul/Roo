import { existsSync, statSync } from 'node:fs'
import {
  constants,
  copyFile,
  link,
  mkdir,
  rename,
  rm,
  symlink,
} from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

/**
 * What tells one file from another that has taken its name: its number on
 * the disk, its size and when it was last written.
 */
export interface FileIdentity {
  disk: string
  number: string
  size: number
  writtenAt: string
}

/** Undefined when there is no file at `path`. */
export function identityOf(path: string): FileIdentity | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    if (!stat.isFile()) return undefined
    return {
      disk: String(stat.dev),
      number: String(stat.ino),
      size: Number(stat.size),
      writtenAt: String(stat.mtimeNs),
    }
  } catch {
    return undefined
  }
}

export function isSameFile(
  path: string,
  identity: FileIdentity | undefined,
): boolean {
  const found = identityOf(path)
  return (
    found !== undefined &&
    identity !== undefined &&
    found.disk === identity.disk &&
    found.number === identity.number &&
    found.size === identity.size &&
    found.writtenAt === identity.writtenAt
  )
}

/** Names tried before giving up: "file.pdf", "file (1).pdf", and so on. */
const MAX_NAMES = 1_000

/** Nothing opens a file with this ending. */
const UNCONFIRMED = '.unconfirmed'

/**
 * Renames a finished download so that it cannot be opened by mistake while
 * the user is asked about it. Returns the new path.
 */
export async function setFileAside(path: string): Promise<string> {
  for (let number = 0; number < MAX_NAMES; number++) {
    const target = `${path}${number === 0 ? '' : ` (${number})`}${UNCONFIRMED}`
    if (existsSync(target)) continue
    await rename(path, target)
    return target
  }
  throw new Error(`No free name for ${basename(path)}`)
}

/**
 * Moves a file to `wanted` and returns its new path. Never replaces a file:
 * a taken name gets a number, as the browser does it.
 */
export async function moveFile(path: string, wanted: string): Promise<string> {
  const extension = extname(wanted)
  const stem = basename(wanted, extension)
  for (let number = 0; number < MAX_NAMES; number++) {
    const target =
      number === 0
        ? wanted
        : join(dirname(wanted), `${stem} (${number})${extension}`)
    if (!(await place(path, target))) continue
    await rm(path, { force: true })
    return target
  }
  throw new Error(`No free name for ${wanted}`)
}

/**
 * Moves a finished download into `folder` and returns its new path.
 *
 * The browser's own download list still knows the old path, so a link to the
 * new one stays there. Where links are not allowed (Windows without developer
 * mode) that list shows the file as removed; the file itself is in `folder`.
 */
export async function moveDownload(
  path: string,
  folder: string,
  name = basename(path),
): Promise<string> {
  await mkdir(folder, { recursive: true })
  const target = await moveFile(path, join(folder, name))
  await symlink(target, path).catch(() => undefined)
  return target
}

/** Room under the usual 255-byte filename limit, also for a number suffix. */
const MAX_DOWNLOAD_NAME_BYTES = 200

/** Names Windows keeps for devices; it refuses them with any extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/i

const UNSAFE_NAME_CHARS = '<>:"/\\|?*'

/** Replaces characters no common filesystem accepts with a dash. */
function cleanDownloadName(name: string): string {
  let out = ''
  for (const character of name.normalize('NFC')) {
    const code = character.codePointAt(0) ?? 0
    out +=
      code < 0x20 || UNSAFE_NAME_CHARS.includes(character) ? '-' : character
  }
  return out.replace(/^[. ]+|[. ]+$/g, '')
}

/** A server-suggested file name that a filesystem can hold, keeping its extension. */
export function safeDownloadName(name: string): string {
  const cleaned = cleanDownloadName(name)
  if (!cleaned) return 'download'
  let kept = cleaned
  if (Buffer.byteLength(kept) > MAX_DOWNLOAD_NAME_BYTES) {
    const dot = kept.lastIndexOf('.')
    const extension =
      dot > 0 && Buffer.byteLength(kept.slice(dot)) <= 32 ? kept.slice(dot) : ''
    const stem = extension ? kept.slice(0, dot) : kept
    let head = ''
    let bytes = 0
    const room = MAX_DOWNLOAD_NAME_BYTES - Buffer.byteLength(extension)
    for (const character of stem) {
      const size = Buffer.byteLength(character)
      if (bytes + size > room) break
      head += character
      bytes += size
    }
    head = head.replace(/[. ]+$/g, '')
    kept = `${head || 'download'}${extension}`
  }
  const dot = kept.indexOf('.')
  const stem = dot === -1 ? kept : kept.slice(0, dot)
  if (!WINDOWS_DEVICE.test(stem)) return kept
  return `${stem}-file${kept.slice(stem.length)}`
}

/** Puts the file at `target` too; false when something is there already. */
async function place(path: string, target: string): Promise<boolean> {
  try {
    await link(path, target)
    return true
  } catch (error) {
    if (isTaken(error)) return false
    // Another disk, or one without hard links.
  }
  try {
    await copyFile(path, target, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if (isTaken(error)) return false
    throw error
  }
}

function isTaken(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST'
}
