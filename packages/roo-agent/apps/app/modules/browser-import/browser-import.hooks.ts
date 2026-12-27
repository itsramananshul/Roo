import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import {
  deletePasswordFiles,
  exportImportPasswords,
  getImportSources,
  type ImportDataType,
  type ImportSource,
  openFullDiskAccessSettings,
  type PasswordExport,
  readImportBookmarks,
  readImportHistory,
} from './browser-import.api'
import {
  type BookmarkFolderStore,
  chromeBookmarksApi,
  chromeHistoryApi,
  type WriteCounts,
  writeBookmarks,
  writeHistory,
} from './browser-import.writers'

const FOLDER_IDS_KEY = 'roo.browserImportFolders'
let folderWrite = Promise.resolve()

/** Keeps each source's bookmarks folder id across profile name changes. */
const importFolderStore: BookmarkFolderStore = {
  async get(sourceId) {
    try {
      const stored = await chrome.storage.local.get(FOLDER_IDS_KEY)
      const ids = stored[FOLDER_IDS_KEY] as Record<string, string> | undefined
      return ids?.[sourceId]
    } catch {
      return undefined
    }
  },
  async set(sourceId, folderId) {
    folderWrite = folderWrite
      .then(async () => {
        const stored = await chrome.storage.local.get(FOLDER_IDS_KEY)
        const ids = (stored[FOLDER_IDS_KEY] as Record<string, string>) ?? {}
        await chrome.storage.local.set({
          [FOLDER_IDS_KEY]: { ...ids, [sourceId]: folderId },
        })
      })
      .catch(() => {})
    await folderWrite
  },
}

/** Query keys for /browser-import; invalidate through these, never literals. */
export const BROWSER_IMPORT_QUERY_KEYS = {
  sources: ['browser-import', 'sources'] as const,
}

export function useImportSources() {
  return useQuery({
    queryKey: BROWSER_IMPORT_QUERY_KEYS.sources,
    queryFn: getImportSources,
    // Detection reads other apps' folders; don't repeat it on every focus.
    refetchOnWindowFocus: false,
  })
}

export type ImportStepResult =
  | { type: 'bookmarks' | 'history'; status: 'done'; counts: WriteCounts }
  | { type: 'passwords'; status: 'ready'; export: PasswordExport }
  | { type: ImportDataType; status: 'error'; message: string; code?: string }

export interface ImportProgress {
  type: ImportDataType
  done: number
  total?: number
}

/**
 * Runs the selected data types for one source in order: bookmarks, history,
 * then passwords. One failing type doesn't stop the others; each reports
 * its own result.
 */
export function useSourceImport(source: ImportSource) {
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [results, setResults] = useState<ImportStepResult[]>([])

  const run = useMutation({
    mutationFn: async (types: ImportDataType[]) => {
      const collected: ImportStepResult[] = []
      const record = (result: ImportStepResult) => {
        collected.push(result)
        setResults([...collected])
      }
      setResults([])

      for (const type of types) {
        setProgress({ type, done: 0 })
        try {
          if (type === 'bookmarks') {
            const bookmarks = await readImportBookmarks(source.id)
            const counts = await writeBookmarks(
              chromeBookmarksApi,
              source.importFolderTitle,
              bookmarks,
              (done) => setProgress({ type, done }),
              { sourceId: source.id, store: importFolderStore },
            )
            record({ type, status: 'done', counts })
          } else if (type === 'history') {
            const entries = await readImportHistory(source.id)
            const counts = await writeHistory(
              chromeHistoryApi,
              entries,
              (done) => setProgress({ type, done, total: entries.length }),
            )
            record({ type, status: 'done', counts })
          } else {
            record({
              type,
              status: 'ready',
              export: await exportImportPasswords(source.id),
            })
          }
        } catch (error) {
          record({
            type,
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
            code: (error as { code?: string }).code,
          })
        }
      }
      setProgress(null)
      return collected
    },
  })

  return { run, progress, results }
}

export function useDeletePasswordFiles() {
  return useMutation({
    mutationFn: (directory: string) => deletePasswordFiles(directory),
  })
}

export function useOpenFullDiskAccess() {
  return useMutation({ mutationFn: openFullDiskAccessSettings })
}
