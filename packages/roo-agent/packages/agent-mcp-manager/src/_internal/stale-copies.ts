import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

/** A write takes milliseconds; an hour also covers a slow or shared disk. */
const STALE_AFTER_MS = 60 * 60 * 1000
/** A copy is written right after it is named, so both times agree. */
const WRITE_WINDOW_MS = 60 * 1000

/**
 * Remove the temporary copies of `file` that `atomicWriteFile` left behind
 * when its process was killed. They hold everything the config holds, keys
 * included. Anything that is not clearly such a copy stays, and a failure
 * here never fails the caller.
 */
export async function removeStaleCopies(file: string): Promise<void> {
  // Earlier versions put the copy next to a link, not next to its target.
  const target = await fsp.realpath(file).catch(() => file)
  for (const config of new Set([file, target])) {
    const dir = path.dirname(config)
    const names = await fsp.readdir(dir).catch(() => [])
    for (const name of names) {
      const copy = parseCopyName(name, path.basename(config))
      if (!copy || !hasEnded(copy.pid)) continue
      const full = path.join(dir, name)
      if (!(await isUntouchedAndOld(full, copy.writtenAt))) continue
      await fsp.unlink(full).catch(() => undefined)
    }
  }
}

function parseCopyName(
  name: string,
  configName: string,
): { pid: number; writtenAt: number } | null {
  if (!name.startsWith(configName)) return null
  const match = /^\.tmp-([1-9]\d{0,9})-(\d{13})$/.exec(
    name.slice(configName.length),
  )
  return match && { pid: Number(match[1]), writtenAt: Number(match[2]) }
}

function hasEnded(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function isUntouchedAndOld(
  file: string,
  writtenAt: number,
): Promise<boolean> {
  const info = await fsp.lstat(file).catch(() => undefined)
  if (!info?.isFile()) return false
  if (process.getuid && info.uid !== process.getuid()) return false
  return (
    Date.now() - writtenAt > STALE_AFTER_MS &&
    Math.abs(info.mtimeMs - writtenAt) < WRITE_WINDOW_MS
  )
}
