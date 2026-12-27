import { Database } from 'bun:sqlite'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { isPathInside } from '../documents/read-policy'

/**
 * Read-only access to the user's Voice Memos library for the `audio` tool, so
 * an agent can list recent memos and transcribe one without the user saving
 * it anywhere first.
 *
 * The recordings live in the Voice Memos app's group container (older macOS:
 * its Application Support folder). Titles, dates and lengths come from the
 * app's Core Data store, CloudRecordings.db (entity CloudRecording: date,
 * duration, encryptedTitle / customLabel, path), opened read-only; without
 * it the files alone are listed. Nothing is ever written or deleted there.
 *
 * macOS guards other apps' data: the first read asks the user whether Roo may
 * access data from other apps. A refusal comes back as EPERM on the app's
 * container, and everything inside it then looks missing (ENOENT), so a
 * missing folder is checked against its container before saying there is no
 * library. Either way the refusal is reported with what to allow.
 */

export const VOICE_MEMOS_ACCESS_HELP =
  'macOS did not let Roo read the Voice Memos library. Ask the user to click Allow when macOS asks whether Roo may access data from other apps, or to turn Roo on in System Settings → Privacy & Security → Full Disk Access, then try again.'

/** macOS System Settings → Privacy & Security → Full Disk Access. */
export const FULL_DISK_ACCESS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'

const SETTINGS_REOPEN_MS = 60_000
let settingsOpenedAt = 0

type Opener = (url: string) => Promise<boolean>

let opener: Opener = async (url) => {
  if (process.platform !== 'darwin') return false
  try {
    const proc = Bun.spawn(['/usr/bin/open', url], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return (await proc.exited) === 0
  } catch {
    return false
  }
}

/** Replaces how System Settings is opened (tests). */
export function setSettingsOpener(next: Opener | undefined): void {
  opener = next ?? opener
  settingsOpenedAt = 0
}

/**
 * Opens the Full Disk Access page of System Settings so the user only has
 * to switch Roo on, and returns the message for the agent. Opened at most
 * once a minute, so retries don't keep popping the window.
 */
export async function voiceMemosAccessHelp(
  now: number = Date.now(),
): Promise<string> {
  if (now - settingsOpenedAt < SETTINGS_REOPEN_MS) {
    return 'macOS did not let Roo read the Voice Memos library. System Settings → Privacy & Security → Full Disk Access is already open for the user: tell them to switch Roo on there (and reopen Roo if macOS asks), then try again.'
  }
  const opened = await opener(FULL_DISK_ACCESS_URL)
  if (!opened) return VOICE_MEMOS_ACCESS_HELP
  settingsOpenedAt = now
  return 'macOS did not let Roo read the Voice Memos library, so Roo opened System Settings → Privacy & Security → Full Disk Access for the user. Tell them to switch Roo on there (and reopen Roo if macOS asks), then try again.'
}

const AUDIO_EXTENSIONS = new Set(['.m4a', '.qta', '.mp4', '.caf', '.wav'])

/** Seconds between 1970-01-01 and Core Data's 2001-01-01 epoch. */
const CORE_DATA_EPOCH = 978_307_200

export function voiceMemosDirs(home: string = homedir()): string[] {
  return [
    join(
      home,
      'Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings',
    ),
    join(home, 'Library/Application Support/com.apple.voicememos/Recordings'),
    join(
      home,
      'Library/Containers/com.apple.VoiceMemos/Data/Library/Application Support/Recordings',
    ),
  ]
}

let dirsOverride: string[] | undefined

/** Points the library somewhere else (tests). */
export function setVoiceMemosDirs(dirs: string[] | undefined): void {
  dirsOverride = dirs
}

export class VoiceMemosError extends Error {
  constructor(
    readonly code: 'denied' | 'missing' | 'not-found' | 'in-icloud',
    message: string,
  ) {
    super(message)
    this.name = 'VoiceMemosError'
  }
}

function denied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EACCES'
}

/**
 * Whether a folder that looks missing sits in a container macOS will not let
 * Roo list (privacy protection hides what is inside).
 */
async function hiddenByPrivacy(dir: string): Promise<boolean> {
  let parent = dirname(dir)
  for (let level = 0; level < 4 && parent !== dirname(parent); level += 1) {
    try {
      await readdir(parent)
      return false
    } catch (error) {
      if (denied(error)) return true
    }
    parent = dirname(parent)
  }
  return false
}

/** The library folder in use, or why there is none. */
export async function voiceMemosDir(): Promise<string> {
  let refused = false
  for (const dir of dirsOverride ?? voiceMemosDirs()) {
    try {
      await readdir(dir)
      return await realpath(dir)
    } catch (error) {
      if (denied(error) || (await hiddenByPrivacy(dir))) refused = true
    }
  }
  if (refused) throw new VoiceMemosError('denied', VOICE_MEMOS_ACCESS_HELP)
  throw new VoiceMemosError(
    'missing',
    'No Voice Memos library was found on this Mac (the Voice Memos app has not recorded or synced anything here).',
  )
}

export interface VoiceMemo {
  title: string
  /** ISO time it was recorded. */
  date?: string
  /** Seconds. */
  duration?: number
  path: string
  /** Only in iCloud: the audio file is not on this Mac yet. */
  inICloudOnly?: boolean
}

interface StoreRow {
  title?: string
  date?: number
  duration?: number
  file: string
  deleted?: boolean
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Rows of the app's store, or undefined when it cannot be read. */
function readStore(dir: string): StoreRow[] | undefined {
  let db: Database | undefined
  try {
    db = new Database(join(dir, 'CloudRecordings.db'), { readonly: true })
    const table = (
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ZCLOUDRECORDING', 'ZRECORDING')",
        )
        .all() as { name: string }[]
    )[0]?.name
    if (!table) return undefined
    const columns = new Set(
      (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (column) => column.name,
      ),
    )
    if (!columns.has('ZPATH')) return undefined
    const pick = (...names: string[]) =>
      names.filter((name) => columns.has(name))
    const wanted = [
      'ZPATH',
      ...pick(
        'ZENCRYPTEDTITLE',
        'ZCUSTOMLABEL',
        'ZCUSTOMLABELFORSORTING',
        'ZDATE',
        'ZDURATION',
        'ZLOCALDURATION',
        'ZEVICTIONDATE',
      ),
    ]
    const rows = db
      .query(`SELECT ${wanted.join(', ')} FROM ${table}`)
      .all() as Record<string, unknown>[]
    return rows.flatMap((row) => {
      if (typeof row.ZPATH !== 'string' || !row.ZPATH) return []
      const date = finite(row.ZDATE)
      const title = firstText(
        row.ZENCRYPTEDTITLE,
        row.ZCUSTOMLABEL,
        row.ZCUSTOMLABELFORSORTING,
      )
      const duration = finite(row.ZDURATION) ?? finite(row.ZLOCALDURATION)
      const deleted =
        row.ZEVICTIONDATE !== null && row.ZEVICTIONDATE !== undefined
      return [
        {
          // Recorded paths are relative to the folder (absolute in old
          // versions); only the folder's own files are ever used.
          file: basename(row.ZPATH),
          ...(title && { title }),
          ...(date !== undefined && { date: date + CORE_DATA_EPOCH }),
          ...(duration !== undefined && { duration }),
          ...(deleted && { deleted }),
        },
      ]
    })
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

/** Length of an MP4/M4A file from its movie header, in seconds. */
export async function mp4Duration(path: string): Promise<number | undefined> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const header = Buffer.alloc(16)
    let offset = 0
    while (offset + 8 <= size) {
      await handle.read(header, 0, 16, offset)
      let boxSize = header.readUInt32BE(0)
      const type = header.toString('latin1', 4, 8)
      let body = 8
      if (boxSize === 1) {
        boxSize = Number(header.readBigUInt64BE(8))
        body = 16
      } else if (boxSize === 0) {
        boxSize = size - offset
      }
      if (boxSize < body) return undefined
      if (type === 'moov') {
        const length = Math.min(boxSize - body, 16 * 1024 * 1024)
        const moov = Buffer.alloc(length)
        await handle.read(moov, 0, length, offset + body)
        const at = moov.indexOf('mvhd', 0, 'latin1')
        if (at < 4) return undefined
        const version = moov[at + 4]
        const base = at + 8
        const [timescale, duration] =
          version === 1
            ? [
                moov.readUInt32BE(base + 16),
                Number(moov.readBigUInt64BE(base + 20)),
              ]
            : [moov.readUInt32BE(base + 8), moov.readUInt32BE(base + 12)]
        return timescale > 0 ? duration / timescale : undefined
      }
      offset += boxSize
    }
    return undefined
  } catch {
    return undefined
  } finally {
    await handle.close()
  }
}

/**
 * Recent voice memos, newest first: title (the store's, else the file name),
 * date, length and path. Memos kept only in iCloud are listed as such.
 */
export async function listVoiceMemos(limit = 20): Promise<{
  dir: string
  memos: VoiceMemo[]
  total: number
  titles: boolean
}> {
  const dir = await voiceMemosDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if (denied(error)) {
      throw new VoiceMemosError('denied', VOICE_MEMOS_ACCESS_HELP)
    }
    throw error
  }
  const files = new Set(
    names.filter((name) => AUDIO_EXTENSIONS.has(extname(name).toLowerCase())),
  )
  const store = readStore(dir)
  const memos: (VoiceMemo & { at: number })[] = []
  const seen = new Set<string>()
  for (const row of store ?? []) {
    if (seen.has(row.file)) continue
    seen.add(row.file)
    if (row.deleted) continue
    const present = files.has(row.file)
    memos.push({
      title: row.title ?? row.file.replace(/\.[^.]+$/, ''),
      path: join(dir, row.file),
      at: row.date ?? 0,
      ...(row.date !== undefined && {
        date: new Date(row.date * 1000).toISOString(),
      }),
      ...(row.duration !== undefined && {
        duration: Math.round(row.duration * 10) / 10,
      }),
      ...(!present && { inICloudOnly: true }),
    })
  }
  // Files the store does not know (or no readable store): dated by the file.
  for (const name of files) {
    if (seen.has(name)) continue
    const path = join(dir, name)
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) continue
    const duration = await mp4Duration(path)
    memos.push({
      title: name.replace(/\.[^.]+$/, ''),
      path,
      at: info.mtimeMs / 1000,
      date: new Date(info.mtimeMs).toISOString(),
      ...(duration !== undefined && {
        duration: Math.round(duration * 10) / 10,
      }),
    })
  }
  memos.sort((a, b) => b.at - a.at)
  return {
    dir,
    total: memos.length,
    titles: store !== undefined,
    memos: memos.slice(0, limit).map(({ at, ...memo }) => memo),
  }
}

/** The memo the user means: 'latest' or its number in the list (1 = newest). */
export async function pickVoiceMemo(
  which: 'latest' | number,
): Promise<VoiceMemo> {
  const index = which === 'latest' ? 1 : which
  const { memos, total } = await listVoiceMemos(Math.max(index, 1))
  const memo = memos[index - 1]
  if (!memo) {
    throw new VoiceMemosError(
      'not-found',
      total === 0
        ? 'The Voice Memos library has no recordings.'
        : `There are only ${total} voice memos; list them with action="voice_memos".`,
    )
  }
  if (memo.inICloudOnly) {
    throw new VoiceMemosError(
      'in-icloud',
      'That memo is only in iCloud and not downloaded to this Mac yet; ask the user to open it once in the Voice Memos app.',
    )
  }
  return memo
}

/**
 * The canonical path when `path` is a recording in the Voice Memos library
 * (read only by the audio tool), else undefined.
 */
export async function voiceMemoPath(path: string): Promise<string | undefined> {
  const candidates = dirsOverride ?? voiceMemosDirs()
  const realCandidates = await Promise.all(
    candidates.map((dir) => realpath(dir).catch(() => resolve(dir))),
  )
  let wanted: string
  try {
    wanted = await realpath(path)
  } catch (error) {
    const lexical = resolve(path)
    if (
      denied(error) &&
      (candidates.some((dir) => isPathInside(resolve(dir), lexical)) ||
        realCandidates.some((dir) => isPathInside(dir, lexical)))
    ) {
      throw new VoiceMemosError('denied', VOICE_MEMOS_ACCESS_HELP)
    }
    return undefined
  }
  const inLibrary = realCandidates.some((dir) => isPathInside(dir, wanted))
  if (!inLibrary) return undefined
  let dir: string
  try {
    dir = await voiceMemosDir()
  } catch (error) {
    if (error instanceof VoiceMemosError) throw error
    return undefined
  }
  return isPathInside(dir, wanted) ? wanted : undefined
}
