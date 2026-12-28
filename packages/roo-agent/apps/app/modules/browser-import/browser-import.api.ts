import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'

/**
 * REST client for /browser-import (apps/server/src/api/routes/browser-import.ts).
 * The server reads other browsers' files on this Mac; this page writes the
 * bookmarks and history through chrome.bookmarks / chrome.history. Passwords
 * never come back over HTTP: the server writes a private CSV file and returns
 * its path for the password manager's "Import passwords".
 */

export type ImportBrowserId =
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'comet'
  | 'opera'
  | 'safari'

export type ImportDataType = 'bookmarks' | 'history' | 'passwords'

/** builtin: chrome://settings/importData. roo: this page. manual: user export. */
export type ImportMethod = 'builtin' | 'roo' | 'manual'

export type ImportAccessProblem =
  | 'permission-denied'
  | 'full-disk-access-required'

export interface ImportSource {
  id: string
  browser: ImportBrowserId
  browserName: string
  profileId: string
  profileName: string
  importFolderTitle: string
  earlierFolderTitle?: string
  accessProblem?: ImportAccessProblem
  data: Record<ImportDataType, { available: boolean; method: ImportMethod }>
}

export interface ImportSourcesResponse {
  supported: boolean
  sources: ImportSource[]
  limits?: { historyEntries: number; historyDays: number }
}

export interface ImportedBookmark {
  title: string
  url?: string
  children?: ImportedBookmark[]
}

export interface ImportedHistoryEntry {
  url: string
  title: string
  visitCount: number
  lastVisitMs: number
}

export interface PasswordExport {
  directory: string
  files: string[]
  expiresAt: number
  count: number
  skipped: number
}

/** A failed request, with the server's machine-readable code when it sent one. */
export class BrowserImportRequestError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

async function importRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await resolveAgentServerUrl()
  const response = await fetch(`${base}/browser-import${path}`, {
    cache: 'no-store',
    ...init,
    headers: init?.body
      ? { 'content-type': 'application/json', ...init.headers }
      : init?.headers,
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    let code: string | undefined
    try {
      const body = (await response.json()) as {
        error?: unknown
        code?: unknown
      }
      if (typeof body.error === 'string') message = body.error
      if (typeof body.code === 'string') code = body.code
    } catch {}
    throw new BrowserImportRequestError(message, code)
  }
  return (await response.json()) as T
}

const forSource = (sourceId: string): RequestInit => ({
  method: 'POST',
  body: JSON.stringify({ sourceId }),
})

export function getImportSources(): Promise<ImportSourcesResponse> {
  return importRequest('/sources')
}

export async function readImportBookmarks(
  sourceId: string,
): Promise<ImportedBookmark[]> {
  return (
    await importRequest<{ bookmarks: ImportedBookmark[] }>(
      '/bookmarks',
      forSource(sourceId),
    )
  ).bookmarks
}

export async function readImportHistory(
  sourceId: string,
): Promise<ImportedHistoryEntry[]> {
  return (
    await importRequest<{ entries: ImportedHistoryEntry[] }>(
      '/history',
      forSource(sourceId),
    )
  ).entries
}

export function exportImportPasswords(
  sourceId: string,
): Promise<PasswordExport> {
  return importRequest('/passwords', forSource(sourceId))
}

export function deletePasswordFiles(
  directory: string,
): Promise<{ removed: number }> {
  return importRequest(
    `/passwords/files?directory=${encodeURIComponent(directory)}`,
    { method: 'DELETE' },
  )
}

export function openFullDiskAccessSettings(): Promise<{ opened: boolean }> {
  return importRequest('/open-full-disk-access', { method: 'POST' })
}
