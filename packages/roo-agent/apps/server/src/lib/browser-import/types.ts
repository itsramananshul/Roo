/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Wire shapes for /browser-import, shared by the readers and the route. */

import type { BrowserId, ImportDataType, ImportMethod } from './browsers'
import type { ImportAccessProblem } from './files'

/** A folder has children and no url; a bookmark has a url. */
export interface ImportedBookmark {
  title: string
  url?: string
  children?: ImportedBookmark[]
}

export interface ImportedHistoryEntry {
  url: string
  title: string
  visitCount: number
  /** Milliseconds since the Unix epoch, as recorded by the other browser. */
  lastVisitMs: number
}

/** One login, decrypted. Lives only in memory until it is written to CSV. */
export interface ImportedLogin {
  url: string
  username: string
  password: string
}

export interface ImportSourceData {
  available: boolean
  method: ImportMethod
}

/** One browser profile Roo found on this Mac. */
export interface ImportSource {
  /** `<browser>:<profile id>`; the route re-detects instead of trusting it. */
  id: string
  browser: BrowserId
  browserName: string
  profileId: string
  profileName: string
  /** Folder the extension creates for bookmarks, e.g. "Imported from Brave". */
  importFolderTitle: string
  /** The title this profile's folder had before profiles of one name differed. */
  earlierFolderTitle?: string
  /** Set when macOS refused to let Roo look inside the browser's folder. */
  accessProblem?: ImportAccessProblem
  data: Record<ImportDataType, ImportSourceData>
}
