import dayjs from 'dayjs'
import type { ShelfFile } from './files.hooks'

/** "1.4 MB", "12 KB", "512 B". */
export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/** "14:05" today, "Mon 14:05" this week, otherwise "3 Nov 2026". */
export function formatFileTime(iso: string, now = dayjs()): string {
  const time = dayjs(iso)
  if (time.isSame(now, 'day')) return time.format('HH:mm')
  if (now.diff(time, 'day') < 7) return time.format('ddd HH:mm')
  return time.format('D MMM YYYY')
}

export type FileIconKind =
  | 'image'
  | 'pdf'
  | 'sheet'
  | 'slides'
  | 'text'
  | 'file'

export function fileIconKind(
  file: Pick<ShelfFile, 'mediaType' | 'name'>,
): FileIconKind {
  const { mediaType } = file
  if (mediaType.startsWith('image/')) return 'image'
  if (mediaType === 'application/pdf') return 'pdf'
  if (mediaType === 'text/csv' || mediaType.includes('spreadsheet'))
    return 'sheet'
  if (mediaType.includes('presentation')) return 'slides'
  if (
    mediaType.startsWith('text/') ||
    mediaType.includes('json') ||
    mediaType.includes('word')
  ) {
    return 'text'
  }
  return 'file'
}

export type ShelfFilter = 'all' | 'downloads' | 'documents'

/**
 * Scratch captures (snapshot dumps, raw screenshots) are hidden unless asked
 * for: they are tool plumbing, and would bury what the user asked for.
 */
export function filterShelfFiles(
  files: readonly ShelfFile[],
  filter: ShelfFilter,
  showCaptures: boolean,
): ShelfFile[] {
  return files.filter((file) => {
    if (file.kind === 'capture' && !showCaptures) return false
    if (filter === 'downloads') return file.kind === 'download'
    if (filter === 'documents') return file.kind !== 'download'
    return true
  })
}

export interface DownloadDelta {
  id: number
  state?: { current: string }
  error?: { current: string }
}

export interface DownloadsApi {
  download(options: { url: string; filename?: string }): Promise<number>
  erase?(query: { id: number }): Promise<unknown>
  onChanged: {
    addListener(listener: (delta: DownloadDelta) => void): void
    removeListener(listener: (delta: DownloadDelta) => void): void
  }
}

/**
 * Starts a download and waits for Chrome to finish it. A missing file still
 * creates a download first and fails later with an interrupted state, so the
 * shelf needs to watch that state to report the failure and drop its entry.
 */
export async function downloadFileAndWait(
  downloads: DownloadsApi,
  options: { url: string; filename: string },
): Promise<void> {
  let id: number | undefined
  let settled = false
  const queued: DownloadDelta[] = []
  let resolve!: () => void
  let reject!: (error: Error) => void
  const done = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  const listener = (delta: DownloadDelta) => {
    if (id === undefined) {
      queued.push(delta)
      return
    }
    if (settled || delta.id !== id) return
    if (delta.state?.current === 'complete') {
      settled = true
      downloads.onChanged.removeListener(listener)
      resolve()
    } else if (delta.state?.current === 'interrupted') {
      settled = true
      downloads.onChanged.removeListener(listener)
      reject(new Error(delta.error?.current ?? 'Download interrupted'))
      if (downloads.erase) {
        try {
          void Promise.resolve(downloads.erase({ id })).catch(() => undefined)
        } catch {
          // Cleanup is best effort; the download error is already reported.
        }
      }
    }
  }
  downloads.onChanged.addListener(listener)
  try {
    try {
      id = await downloads.download(options)
    } catch (error) {
      // Chrome refuses names unsafe on any system (aux.txt, x.lnk); without
      // one it uses the server's Content-Disposition name.
      if (!options.filename) throw error
      id = await downloads.download({ url: options.url })
    }
  } catch (error) {
    settled = true
    downloads.onChanged.removeListener(listener)
    throw error
  }
  for (const delta of queued) {
    if (delta.id === id) listener(delta)
  }
  queued.length = 0
  return done
}
