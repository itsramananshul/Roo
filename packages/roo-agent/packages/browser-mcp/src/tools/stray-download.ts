import { constants, copyFile, link, mkdir, rm, symlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

/** Names tried before giving up: "file.pdf", "file (1).pdf", and so on. */
const MAX_NAMES = 1_000

/**
 * Moves a finished download into `folder` and returns its new path. Never
 * replaces a file: a taken name gets a number, as the browser does it.
 *
 * The browser's own download list still knows the old path, so a link to the
 * new one stays there. Where links are not allowed (Windows without developer
 * mode) that list shows the file as removed; the file itself is in `folder`.
 */
export async function moveDownload(
  path: string,
  folder: string,
): Promise<string> {
  await mkdir(folder, { recursive: true })
  const extension = extname(path)
  const stem = basename(path, extension)
  for (let number = 0; number < MAX_NAMES; number++) {
    const target = join(
      folder,
      number === 0 ? `${stem}${extension}` : `${stem} (${number})${extension}`,
    )
    if (!(await place(path, target))) continue
    await rm(path, { force: true })
    await symlink(target, path).catch(() => undefined)
    return target
  }
  throw new Error(`No free name for ${basename(path)} in ${folder}`)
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
