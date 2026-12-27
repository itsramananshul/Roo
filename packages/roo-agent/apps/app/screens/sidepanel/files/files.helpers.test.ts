import { describe, expect, it } from 'bun:test'
import dayjs from 'dayjs'
import {
  type DownloadDelta,
  type DownloadsApi,
  downloadFileAndWait,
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

function fakeDownloads(id: number) {
  const listeners = new Set<(delta: DownloadDelta) => void>()
  const erased: number[] = []
  const api: DownloadsApi = {
    download: async () => id,
    erase: async (query) => {
      erased.push(query.id)
    },
    onChanged: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
  }
  const emit = (delta: DownloadDelta) => {
    for (const listener of [...listeners]) listener(delta)
  }
  return { api, listeners, erased, emit }
}

describe('downloadFileAndWait', () => {
  it('waits for the download to complete and then stops listening', async () => {
    const downloads = fakeDownloads(7)
    const done = downloadFileAndWait(downloads.api, {
      url: 'http://127.0.0.1/files/raw?path=/out/a.pdf&download=1',
      filename: 'a.pdf',
    })
    await Promise.resolve()
    expect(downloads.listeners.size).toBe(1)
    downloads.emit({ id: 7, state: { current: 'complete' } })
    await expect(done).resolves.toBeUndefined()
    expect(downloads.listeners.size).toBe(0)
  })

  it('retries without a filename when Chrome refuses the name', async () => {
    const downloads = fakeDownloads(9)
    const calls: Array<{ url: string; filename?: string }> = []
    downloads.api.download = async (options) => {
      calls.push(options)
      if ('filename' in options) throw new Error('Invalid filename')
      return 9
    }
    const done = downloadFileAndWait(downloads.api, {
      url: 'http://127.0.0.1/files/raw?path=/out/aux.txt&download=1',
      filename: 'aux.txt',
    }).then(
      () => 'resolved',
      (error) => `rejected:${error}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toEqual([
      {
        url: 'http://127.0.0.1/files/raw?path=/out/aux.txt&download=1',
        filename: 'aux.txt',
      },
      { url: 'http://127.0.0.1/files/raw?path=/out/aux.txt&download=1' },
    ])
    downloads.emit({ id: 9, state: { current: 'complete' } })
    await expect(done).resolves.toBe('resolved')
  })

  it('rejects when the server answers 404 after the download was created', async () => {
    const downloads = fakeDownloads(4)
    const done = downloadFileAndWait(downloads.api, {
      url: 'http://127.0.0.1/files/raw?path=/out/zap.pdf&download=1',
      filename: 'zap.pdf',
    })
    await Promise.resolve()
    downloads.emit({
      id: 4,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_BAD_CONTENT' },
    })
    await expect(done).rejects.toThrow('SERVER_BAD_CONTENT')
    expect(downloads.listeners.size).toBe(0)
    expect(downloads.erased).toEqual([4])
  })

  it('still reports the failure when erasing the entry throws at once', async () => {
    const downloads = fakeDownloads(5)
    downloads.api.erase = () => {
      throw new Error('erase failed')
    }
    const done = downloadFileAndWait(downloads.api, {
      url: 'http://127.0.0.1/files/raw?path=/out/zap.pdf&download=1',
      filename: 'zap.pdf',
    })
    await Promise.resolve()
    downloads.emit({
      id: 5,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_BAD_CONTENT' },
    })
    await expect(done).rejects.toThrow('SERVER_BAD_CONTENT')
    expect(downloads.listeners.size).toBe(0)
  })
})
