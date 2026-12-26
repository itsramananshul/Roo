/**
 * Reads and writes that refuse links, for paths inside a workspace.
 *
 * Checking a path and then opening it by name leaves a gap: Python code of the
 * same conversation keeps running beside the tools, may write only inside the
 * workspace and not read the user's home folder, and can put a link to any
 * other place under the checked name just before the file is opened. The server
 * is not held to the workspace, so only the open itself can refuse that. The
 * paths come from path-boundary.ts, which has already followed every link the
 * user or the agent made.
 */

import { constants, type Stats } from 'node:fs'
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const isMac = process.platform === 'darwin'

/**
 * O_NOFOLLOW_ANY from macOS's sys/fcntl.h, which Node does not name: refuses a
 * link anywhere in the path. Elsewhere O_NOFOLLOW covers the last part only;
 * code is not confined to the workspace there, so it gains nothing by a link.
 */
const NO_LINKS = isMac ? 0x20000000 : (constants.O_NOFOLLOW ?? 0)

const OPEN_FLAGS = {
  r: constants.O_RDONLY,
  w: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
  a: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
}

const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | NO_LINKS

/** The open mode `mode`, failing with ELOOP on a link where the system can. */
export function withoutLinks(mode: keyof typeof OPEN_FLAGS): string | number {
  return NO_LINKS ? OPEN_FLAGS[mode] | NO_LINKS : mode
}

/** Reads the file at a resolved workspace path. */
export async function readWithoutLinks(
  path: string,
): Promise<Buffer<ArrayBuffer>> {
  return await readFile(path, { flag: withoutLinks('r') })
}

/**
 * Runs `use` with a name for the folder at a resolved workspace path. Names
 * looked up below it are those of this very folder, whatever replaced its path
 * since; `use` must not follow links among them.
 */
export async function inFolderWithoutLinks<T>(
  path: string,
  use: (folder: string) => Promise<T>,
): Promise<T> {
  if (!isMac) return await use(path)
  const folder = await open(path, FOLDER_FLAGS)
  try {
    return await use(await lastingName(folder, path))
  } finally {
    await folder.close()
  }
}

/** Size, kind and dates of what is at a resolved workspace path. */
export async function statWithoutLinks(path: string): Promise<Stats> {
  return await inFolderWithoutLinks(dirname(path), (folder) =>
    lstat(join(folder, basename(path))),
  )
}

/** Overwrites or creates the file at a resolved workspace path. */
export async function writeWithoutLinks(
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  await writeFile(path, content, { flag: withoutLinks('w') })
}

/** Creates the folder at a resolved workspace path, and those above it. */
export async function makeFolderWithoutLinks(path: string): Promise<void> {
  const existing = await stat(path).catch(() => null)
  if (existing?.isDirectory()) return
  if (!isMac) {
    await mkdir(path, { recursive: true })
    return
  }
  const folder = await openOrMakeFolder(path)
  await folder.close()
}

async function openOrMakeFolder(path: string): Promise<FileHandle> {
  try {
    return await open(path, FOLDER_FLAGS)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const parent = await openOrMakeFolder(dirname(path))
  try {
    await mkdir(join(await lastingName(parent, dirname(path)), basename(path)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    await parent.close()
  }
  return await open(path, FOLDER_FLAGS)
}

/**
 * macOS's name for an open folder by its number, which still means that folder
 * after its path was replaced: mkdir and readdir have no flag that refuses
 * links. Disks without such names (exFAT, network) fail for their top folder,
 * number 2, too and get the ordinary path.
 */
async function lastingName(folder: FileHandle, path: string): Promise<string> {
  const { dev, ino } = await folder.stat({ bigint: true })
  const isSupported = await lstat(`/.vol/${dev}/2`).then(
    () => true,
    () => false,
  )
  return isSupported ? `/.vol/${dev}/${ino}` : path
}
