import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { getToolOutputDir } from '../tool-output-dir'
import { identityOf, moveDownload, safeDownloadName } from './downloaded-file'

/**
 * While `download` waits for its file, a download of the user can land in its
 * private folder. The tracker moves it to the user's folder when it is
 * finished. If the server ends before that, nobody would know of the file: so
 * each download that begins in such a folder is noted on the disk until it is
 * where it belongs, and the next server reads the notes (returnLeftDownloads).
 */
interface CaptureNote {
  /** Where Chromium saves the file: under the download's guid. */
  path: string
  /** The name to give it; notes from older servers have none. */
  name?: string
  /** The server process that looks after it. */
  pid: number
}

const PREFIX = 'arriving-'

/** Overridable in tests only. */
export const leftDownloadsTiming = {
  /** A download can go on arriving after the server has ended. */
  retryMs: 30_000,
  tries: 120,
}

function notePath(folder: string, guid: string): string {
  const name = guid.replace(/[^\w-]/g, '')
  return join(dirname(folder), `${PREFIX}${name}.json`)
}

export function noteCaptured(folder: string, guid: string, name: string): void {
  const note: CaptureNote = {
    path: join(folder, guid),
    name: safeDownloadName(name),
    pid: process.pid,
  }
  try {
    mkdirSync(dirname(folder), { recursive: true })
    writeFileSync(notePath(folder, guid), JSON.stringify(note), { mode: 0o600 })
  } catch {
    // Without the note only a crash right now would strand the file.
  }
}

export function forgetCaptured(folder: string, guid: string): void {
  rmSync(notePath(folder, guid), { force: true })
}

/** Moves what an earlier server has left behind to the user's folder. */
export async function returnLeftDownloads(
  userFolder: () => Promise<string>,
): Promise<void> {
  const root = await getToolOutputDir()
  for (let turn = 0; turn < leftDownloadsTiming.tries; turn++) {
    let arriving = 0
    for (const entry of await readdir(root)) {
      if (!entry.startsWith(PREFIX)) continue
      if (!(await settle(join(root, entry), userFolder))) arriving++
    }
    if (arriving === 0) return
    await Bun.sleep(leftDownloadsTiming.retryMs)
  }
}

/** False while the file is still arriving, or another server has it. */
async function settle(
  file: string,
  userFolder: () => Promise<string>,
): Promise<boolean> {
  try {
    const { path, name, pid } = JSON.parse(
      await readFile(file, 'utf8'),
    ) as CaptureNote
    if (pid === process.pid || isRunning(pid)) return true
    if (identityOf(path)) {
      await moveDownload(path, await userFolder(), name ?? basename(path))
    } else if (isArriving(dirname(path))) return false
  } catch {
    // An unreadable note, or a full disk: leave everything as it is.
    return true
  }
  await rm(file, { force: true })
  return true
}

function isArriving(folder: string): boolean {
  try {
    return readdirSync(folder).some((name) => name.endsWith('.crdownload'))
  } catch {
    return false
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
