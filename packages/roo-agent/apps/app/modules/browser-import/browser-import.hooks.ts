import { useMutation, useQuery } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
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
  async isRemembered(folderId) {
    try {
      const stored = await chrome.storage.local.get(FOLDER_IDS_KEY)
      const ids = stored[FOLDER_IDS_KEY] as Record<string, string> | undefined
      return Object.values(ids ?? {}).includes(folderId)
    } catch {
      // A folder of its own is never wrong.
      return true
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
 * its own result. The run and its result live outside the card so leaving
 * the page keeps them, and a second start joins or waits rather than
 * importing the same profile twice at once.
 */
interface SourceImportState {
  running: boolean
  progress: ImportProgress | null
  results: ImportStepResult[]
}

const EMPTY_IMPORT_STATE: SourceImportState = {
  running: false,
  progress: null,
  results: [],
}
const importStates = new Map<string, SourceImportState>()
const importRuns = new Map<string, Promise<ImportStepResult[]>>()
const importListeners = new Set<() => void>()

const importStateOf = (sourceId: string): SourceImportState =>
  importStates.get(sourceId) ?? EMPTY_IMPORT_STATE

function setImportState(sourceId: string, next: SourceImportState): void {
  importStates.set(sourceId, next)
  for (const listener of importListeners) listener()
}

function subscribeImport(listener: () => void): () => void {
  importListeners.add(listener)
  return () => {
    importListeners.delete(listener)
  }
}

/** Drops a deleted password file from the kept results, so no card offers it. */
function forgetPasswordExport(directory: string): void {
  for (const [sourceId, state] of importStates) {
    const results = state.results.filter(
      (result) =>
        result.type !== 'passwords' ||
        result.status !== 'ready' ||
        result.export.directory !== directory,
    )
    if (results.length !== state.results.length) {
      setImportState(sourceId, { ...state, results })
    }
  }
}

function runSourceImport(
  source: ImportSource,
  types: ImportDataType[],
): Promise<ImportStepResult[]> {
  const existing = importRuns.get(source.id)
  if (existing) return existing
  setImportState(source.id, { running: true, progress: null, results: [] })
  const update = (patch: Partial<SourceImportState>) =>
    setImportState(source.id, { ...importStateOf(source.id), ...patch })
  let started: Promise<ImportStepResult[]>
  started = Promise.resolve()
    .then(async () => {
      const collected: ImportStepResult[] = []
      const record = (result: ImportStepResult) => {
        collected.push(result)
        update({ results: [...collected] })
      }

      for (const type of types) {
        update({ progress: { type, done: 0 } })
        try {
          if (type === 'bookmarks') {
            const bookmarks = await readImportBookmarks(source.id)
            const counts = await writeBookmarks(
              chromeBookmarksApi,
              source.importFolderTitle,
              bookmarks,
              (done) => update({ progress: { type, done } }),
              {
                sourceId: source.id,
                store: importFolderStore,
                earlierTitle: source.earlierFolderTitle,
              },
            )
            record({ type, status: 'done', counts })
          } else if (type === 'history') {
            const entries = await readImportHistory(source.id)
            const counts = await writeHistory(
              chromeHistoryApi,
              entries,
              (done) =>
                update({
                  progress: { type, done, total: entries.length },
                }),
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
      return collected
    })
    .finally(() => {
      update({ running: false, progress: null })
      if (importRuns.get(source.id) === started) importRuns.delete(source.id)
    })
  importRuns.set(source.id, started)
  return started
}

export function useSourceImport(source: ImportSource) {
  const state = useSyncExternalStore(
    subscribeImport,
    () => importStateOf(source.id),
    () => importStateOf(source.id),
  )
  const run = {
    isPending: state.running,
    mutate: (types: ImportDataType[]) => runSourceImport(source, types),
  }
  return { run, progress: state.progress, results: state.results }
}

export function useDeletePasswordFiles() {
  return useMutation({
    mutationFn: async (directory: string) => {
      const deleted = await deletePasswordFiles(directory)
      forgetPasswordExport(directory)
      return deleted
    },
  })
}

export function useOpenFullDiskAccess() {
  return useMutation({ mutationFn: openFullDiskAccessSettings })
}
