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
