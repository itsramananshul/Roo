import type {
  ImportedBookmark,
  ImportedHistoryEntry,
} from './browser-import.api'

/**
 * Writes what the server read from another browser into this profile.
 * The chrome.* calls are behind small interfaces so the merge rules can be
 * tested without a browser.
 *
 * Bookmarks go into one "Imported from <Browser>" folder on the bookmarks
 * bar. Re-importing reuses that folder, merges subfolders by title and skips
 * a bookmark when the same folder already has one with the same title and
 * URL, so running it twice adds only what is new.
 */

export interface BookmarkNode {
  id: string
  title: string
  url?: string
  folderType?: string
}

export interface BookmarksWriterApi {
  getChildren(id: string): Promise<BookmarkNode[]>
  create(input: {
    parentId: string
    title: string
    url?: string
  }): Promise<BookmarkNode>
}

export interface HistoryWriterApi {
  hasVisits(url: string): Promise<boolean>
  addUrl(url: string): Promise<void>
}

export interface WriteCounts {
  added: number
  skipped: number
  failed: number
}

/** chrome.bookmarks stores normalized URLs, so compare normalized forms. */
function normalizeUrl(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}

/** Chrome replaces line breaks, tabs and similar characters in titles. */
const storedTitle = (title: string): string =>
  title.replace(/[\r\n\t\v\f\u0085\u2028\u2029]/g, ' ')

const bookmarkKey = (title: string, url: string) =>
  `${storedTitle(title)}\n${normalizeUrl(url)}`

/** The bookmarks bar: the root child marked as such, else the first one. */
async function bookmarksBarId(api: BookmarksWriterApi): Promise<string> {
  const roots = await api.getChildren('0')
  const bar =
    roots.find((node) => node.folderType === 'bookmarks-bar') ?? roots[0]
  if (!bar) throw new Error('No bookmarks bar to import into')
  return bar.id
}

async function ensureFolder(
  api: BookmarksWriterApi,
  parentId: string,
  title: string,
): Promise<string> {
  const existing = (await api.getChildren(parentId)).find(
    (node) =>
      node.url === undefined && storedTitle(node.title) === storedTitle(title),
  )
  if (existing) return existing.id
  return (await api.create({ parentId, title: storedTitle(title) })).id
}

/** How many links of an import a folder already has, at the same place. */
async function countKnown(
  api: BookmarksWriterApi,
  folderId: string,
  nodes: ImportedBookmark[],
): Promise<{ known: number; total: number }> {
  const children = await api.getChildren(folderId)
  const links = new Set<string>()
  const folders = new Map<string, string>()
  for (const child of children) {
    if (child.url === undefined) folders.set(storedTitle(child.title), child.id)
    else links.add(bookmarkKey(child.title, child.url))
  }
  const count = { known: 0, total: 0 }
  for (const node of nodes) {
    if (node.url !== undefined) {
      count.total++
      if (links.has(bookmarkKey(node.title, node.url))) count.known++
      continue
    }
    const inner = folders.get(storedTitle(node.title))
    const below = inner
      ? await countKnown(api, inner, node.children ?? [])
      : { known: 0, total: countLinks(node.children ?? []) }
    count.known += below.known
    count.total += below.total
  }
  return count
}

const countLinks = (nodes: ImportedBookmark[]): number =>
  nodes.reduce(
    (sum, node) =>
      sum + (node.url !== undefined ? 1 : countLinks(node.children ?? [])),
    0,
  )

/**
 * Two profiles of one name used to share a folder. A profile whose bookmarks
 * are mostly in there already goes on using it; a second folder would hold
 * them all twice.
 */
async function earlierFolder(
  api: BookmarksWriterApi,
  barId: string,
  title: string,
  folderFor: BookmarkFolderFor | undefined,
  bookmarks: ImportedBookmark[],
): Promise<string | undefined> {
  if (!folderFor?.earlierTitle) return undefined
  const folders = (await api.getChildren(barId)).filter(
    (node) => node.url === undefined,
  )
  const titled = (wanted: string) =>
    folders.find((node) => storedTitle(node.title) === storedTitle(wanted))
  const earlier = titled(folderFor.earlierTitle)
  if (!earlier || titled(title)) return undefined
  // The other profile's own by now. Links that both have prove nothing then.
  if (await folderFor.store.isRemembered(earlier.id)) return undefined
  const { known, total } = await countKnown(api, earlier.id, bookmarks)
  return known > 0 && known * 2 >= total ? earlier.id : undefined
}

/** Remembers the import folder of a source while the folder still exists. */
export interface BookmarkFolderStore {
  get(sourceId: string): Promise<string | undefined>
  set(sourceId: string, folderId: string): Promise<void>
  /** Whether the folder is the one of any source. */
  isRemembered(folderId: string): Promise<boolean>
}

interface BookmarkFolderFor {
  sourceId: string
  store: BookmarkFolderStore
  /** The title an older version gave this source's folder. */
  earlierTitle?: string
}

export async function writeBookmarks(
  api: BookmarksWriterApi,
  folderTitle: string,
  bookmarks: ImportedBookmark[],
  onProgress?: (done: number) => void,
  folderFor?: BookmarkFolderFor,
): Promise<WriteCounts> {
  const counts: WriteCounts = { added: 0, skipped: 0, failed: 0 }
  if (bookmarks.length === 0) return counts
  const barId = await bookmarksBarId(api)
  let rootId: string | undefined
  if (folderFor) {
    const remembered = await folderFor.store.get(folderFor.sourceId)
    if (remembered) {
      const children = await api.getChildren(barId)
      if (
        children.some(
          (node) => node.id === remembered && node.url === undefined,
        )
      ) {
        rootId = remembered
      }
    }
  }
  if (!rootId) {
    rootId =
      (await earlierFolder(api, barId, folderTitle, folderFor, bookmarks)) ??
      (await ensureFolder(api, barId, folderTitle))
    if (folderFor) await folderFor.store.set(folderFor.sourceId, rootId)
  }

  const merge = async (parentId: string, nodes: ImportedBookmark[]) => {
    const children = await api.getChildren(parentId)
    const folders = new Map<string, string>()
    const links = new Set<string>()
    for (const child of children) {
      if (child.url === undefined) {
        folders.set(storedTitle(child.title), child.id)
      } else {
        links.add(bookmarkKey(child.title, child.url))
      }
    }

    for (const node of nodes) {
      if (node.url !== undefined) {
        const title = storedTitle(node.title)
        const key = bookmarkKey(title, node.url)
        if (links.has(key)) {
          counts.skipped++
        } else {
          try {
            await api.create({ parentId, title, url: node.url })
            links.add(key)
            counts.added++
          } catch {
            counts.failed++
          }
        }
        onProgress?.(counts.added + counts.skipped + counts.failed)
        continue
      }
      const title = storedTitle(node.title)
      let folderId = folders.get(title)
      if (!folderId) {
        try {
          folderId = (await api.create({ parentId, title })).id
          folders.set(title, folderId)
        } catch {
          counts.failed++
          continue
        }
      }
      await merge(folderId, node.children ?? [])
    }
  }

  await merge(rootId, bookmarks)
  return counts
}

/**
 * Adds history entries. chrome.history.addUrl records a visit "now" and
 * can't take the original date or title, so URLs already in history are
 * skipped to keep a re-import from piling up visits.
 */
export async function writeHistory(
  api: HistoryWriterApi,
  entries: ImportedHistoryEntry[],
  onProgress?: (done: number) => void,
): Promise<WriteCounts> {
  const counts: WriteCounts = { added: 0, skipped: 0, failed: 0 }
  for (const entry of entries) {
    try {
      if (await api.hasVisits(entry.url)) {
        counts.skipped++
      } else {
        await api.addUrl(entry.url)
        counts.added++
      }
    } catch {
      counts.failed++
    }
    onProgress?.(counts.added + counts.skipped + counts.failed)
  }
  return counts
}

export const chromeBookmarksApi: BookmarksWriterApi = {
  getChildren: (id) => chrome.bookmarks.getChildren(id),
  create: (input) => chrome.bookmarks.create(input),
}

export const chromeHistoryApi: HistoryWriterApi = {
  hasVisits: async (url) =>
    (await chrome.history.getVisits({ url })).length > 0,
  addUrl: (url) => chrome.history.addUrl({ url }),
}
