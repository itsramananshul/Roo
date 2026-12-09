import { describe, expect, it } from 'bun:test'
import dayjs from 'dayjs'
import {
  fileIconKind,
  filterShelfFiles,
  formatFileSize,
  formatFileTime,
} from './files.helpers'
import type { ShelfFile } from './files.hooks'

const file = (name: string, kind: ShelfFile['kind']): ShelfFile => ({
  name,
  path: `/out/${name}`,
  size: 1,
  mtime: '2026-12-09T10:00:00.000Z',
  mediaType: 'application/pdf',
  kind,
})

describe('files shelf helpers', () => {
  it('formats sizes and times', () => {
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(12_345)).toBe('12 KB')
    expect(formatFileSize(1.5 * 1024 * 1024)).toBe('1.5 MB')
    const now = dayjs('2026-12-09T12:00:00')
    expect(formatFileTime('2026-12-09T09:30:00', now)).toBe('09:30')
    expect(formatFileTime('2026-11-03T09:30:00', now)).toBe('3 Nov 2026')
  })

  it('hides tool captures unless asked and filters by origin', () => {
    const files = [
      file('a.pdf', 'document'),
      file('b.pdf', 'download'),
      file('snapshot.txt', 'capture'),
    ]
    expect(filterShelfFiles(files, 'all', false).map((f) => f.name)).toEqual([
      'a.pdf',
      'b.pdf',
    ])
    expect(
      filterShelfFiles(files, 'downloads', true).map((f) => f.name),
    ).toEqual(['b.pdf'])
    expect(
      filterShelfFiles(files, 'documents', true).map((f) => f.name),
    ).toEqual(['a.pdf', 'snapshot.txt'])
  })

  it('picks an icon from the media type', () => {
    expect(fileIconKind({ name: 'x.png', mediaType: 'image/png' })).toBe(
      'image',
    )
    expect(fileIconKind({ name: 'x.csv', mediaType: 'text/csv' })).toBe('sheet')
  })
})
