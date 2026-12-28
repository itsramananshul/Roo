import { describe, expect, it } from 'bun:test'
import type { ImportedBookmark } from './browser-import.api'
import {
  type BookmarkNode,
  type BookmarksWriterApi,
  writeBookmarks,
  writeHistory,
} from './browser-import.writers'

/** In-memory bookmarks tree: root '0' with the bar '1' and other '2'. */
function fakeBookmarks() {
  const nodes = new Map<string, BookmarkNode & { parentId: string }>([
    [
      '1',
      {
        id: '1',
        parentId: '0',
        title: 'Bookmarks bar',
        folderType: 'bookmarks-bar',
      },
    ],
    [
      '2',
      { id: '2', parentId: '0', title: 'Other bookmarks', folderType: 'other' },
    ],
  ])
  let next = 3
  const api: BookmarksWriterApi = {
    getChildren: async (id) =>
      [...nodes.values()].filter((n) => n.parentId === id),
    create: async ({ parentId, title, url }) => {
      if (url === 'bad:') throw new Error('Invalid URL')
      const node = {
        id: String(next++),
        parentId,
        // Like Chrome, store a title without line breaks or tabs.
        title: title.replace(/[\r\n\t\v\f]/g, ' '),
        // Like Chrome, store the normalized URL.
        ...(url !== undefined ? { url: new URL(url).href } : {}),
      }
      nodes.set(node.id, node)
      return node
    },
  }
  const tree = (parentId: string): unknown[] =>
    [...nodes.values()]
      .filter((n) => n.parentId === parentId)
      .map((n) => (n.url ? `${n.title} ${n.url}` : { [n.title]: tree(n.id) }))
  return { api, tree }
}

const IMPORT: ImportedBookmark[] = [
  { title: 'Example', url: 'https://example.com' },
  {
    title: 'Work',
    children: [{ title: 'Docs', url: 'https://docs.example/' }],
  },
  { title: 'Broken', url: 'bad:' },
]

function fakeFolderStore() {
  const ids = new Map<string, string>()
  return {
    get: async (sourceId: string) => ids.get(sourceId),
    set: async (sourceId: string, folderId: string) => {
      ids.set(sourceId, folderId)
    },
    isRemembered: async (folderId: string) =>
      [...ids.values()].includes(folderId),
  }
}

describe('writeBookmarks', () => {
  it('stores titles with line breaks and tabs as Chrome does, so re-imports skip them', async () => {
    const { api, tree } = fakeBookmarks()
    const bookmarks: ImportedBookmark[] = [
      { title: 'Two\nlines', url: 'https://two.example/' },
      { title: 'Tab\there', url: 'https://tab.example/' },
      {
        title: 'My\nfolder',
        children: [{ title: 'Child', url: 'https://child.example/' }],
      },
    ]
    expect(
      await writeBookmarks(api, 'Imported\nfrom Safari', bookmarks),
    ).toEqual({
      added: 3,
      skipped: 0,
      failed: 0,
    })
    expect(
      await writeBookmarks(api, 'Imported\nfrom Safari', bookmarks),
    ).toEqual({
      added: 0,
      skipped: 3,
      failed: 0,
    })
    expect(tree('1')).toEqual([
      {
        'Imported from Safari': [
          'Two lines https://two.example/',
          'Tab here https://tab.example/',
          { 'My folder': ['Child https://child.example/'] },
        ],
      },
    ])
  })

  it('creates no folder when there are no bookmarks to import', async () => {
    const { api, tree } = fakeBookmarks()
    expect(await writeBookmarks(api, 'Imported from Brave', [])).toEqual({
      added: 0,
      skipped: 0,
      failed: 0,
    })
    expect(tree('1')).toEqual([])
  })

  it('reuses a source folder when the profile title changes', async () => {
    const { api, tree } = fakeBookmarks()
    const store = fakeFolderStore()
    const edge = { sourceId: 'edge:Default', store }
    expect(
      await writeBookmarks(
        api,
        'Imported from Microsoft Edge',
        [{ title: 'A', url: 'https://a.example/' }],
        undefined,
        edge,
      ),
    ).toEqual({ added: 1, skipped: 0, failed: 0 })
    expect(
      await writeBookmarks(
        api,
        'Imported from Microsoft Edge (Personal)',
        [
          { title: 'A', url: 'https://a.example/' },
          { title: 'B', url: 'https://b.example/' },
        ],
        undefined,
        edge,
      ),
    ).toEqual({ added: 1, skipped: 1, failed: 0 })
    expect(
      await writeBookmarks(
        api,
        'Imported from Microsoft Edge (Work)',
        [{ title: 'W', url: 'https://w.example/' }],
        undefined,
        { sourceId: 'edge:Profile 1', store },
      ),
    ).toEqual({ added: 1, skipped: 0, failed: 0 })
    expect(tree('1')).toEqual([
      {
        'Imported from Microsoft Edge': [
          'A https://a.example/',
          'B https://b.example/',
        ],
      },
      {
        'Imported from Microsoft Edge (Work)': ['W https://w.example/'],
      },
    ])
  })

  describe('two profiles of one name', () => {
    const shared = 'Imported from Microsoft Edge (Personal)'
    const own = 'Imported from Microsoft Edge (Personal (Profile 1))'
    const first = [{ title: 'A', url: 'https://a.example/' }]
    const second: ImportedBookmark[] = [
      { title: 'B', url: 'https://b.example/' },
      {
        title: 'Work',
        children: [{ title: 'Docs', url: 'https://docs.example/' }],
      },
    ]
    const importSecond = (
      api: BookmarksWriterApi,
      bookmarks: ImportedBookmark[],
    ) =>
      writeBookmarks(api, own, bookmarks, undefined, {
        sourceId: 'edge:Profile 1',
        store: fakeFolderStore(),
        earlierTitle: shared,
      })

    it('go on in the folder they shared, without a second copy', async () => {
      const { api, tree } = fakeBookmarks()
      await writeBookmarks(api, shared, first)
      await writeBookmarks(api, shared, second)
      const before = tree('1')
      expect(await importSecond(api, second)).toEqual({
        added: 0,
        skipped: 2,
        failed: 0,
      })
      expect(tree('1')).toEqual(before)
    })

    it('get their own folder when the second is imported for the first time', async () => {
      const { api, tree } = fakeBookmarks()
      await writeBookmarks(api, shared, first)
      expect(await importSecond(api, second)).toMatchObject({ added: 2 })
      expect(tree('1')).toEqual([
        { [shared]: ['A https://a.example/'] },
        {
          [own]: [
            'B https://b.example/',
            { Work: ['Docs https://docs.example/'] },
          ],
        },
      ])
    })

    it('never share one when they were not mixed, however alike they are', async () => {
      const { api, tree } = fakeBookmarks()
      const store = fakeFolderStore()
      const links = (...names: string[]): ImportedBookmark[] =>
        names.map((name) => ({ title: name, url: `https://${name}.example/` }))
      const shown = (...names: string[]) =>
        names.map((name) => `${name} https://${name}.example/`)
      const importBoth = async () => {
        await writeBookmarks(
          api,
          shared,
          links('mail', 'news', 'a1', 'a2'),
          undefined,
          { sourceId: 'edge:Default', store },
        )
        await writeBookmarks(
          api,
          own,
          links('mail', 'news', 'b1', 'b2'),
          undefined,
          { sourceId: 'edge:Profile 1', store, earlierTitle: shared },
        )
      }
      await importBoth()
      await importBoth()
      expect(tree('1')).toEqual([
        { [shared]: shown('mail', 'news', 'a1', 'a2') },
        { [own]: shown('mail', 'news', 'b1', 'b2') },
      ])
    })
  })

  it('imports into one folder on the bar and skips exact duplicates on re-import', async () => {
    const { api, tree } = fakeBookmarks()
    expect(await writeBookmarks(api, 'Imported from Brave', IMPORT)).toEqual({
      added: 2,
      skipped: 0,
      failed: 1,
    })

    const again = await writeBookmarks(api, 'Imported from Brave', [
      ...IMPORT,
      {
        title: 'Work',
        children: [{ title: 'New', url: 'https://new.example/' }],
      },
      { title: 'Example renamed', url: 'https://example.com/' },
    ])
    expect(again).toEqual({ added: 2, skipped: 2, failed: 1 })
    expect(tree('1')).toEqual([
      {
        'Imported from Brave': [
          'Example https://example.com/',
          { Work: ['Docs https://docs.example/', 'New https://new.example/'] },
          'Example renamed https://example.com/',
        ],
      },
    ])
  })
})

describe('writeHistory', () => {
  it('adds new URLs and skips ones already in history', async () => {
    const known = new Set(['https://seen.example/'])
    const added: string[] = []
    const counts = await writeHistory(
      {
        hasVisits: async (url) => known.has(url),
        addUrl: async (url) => {
          if (url.includes('fail')) throw new Error('nope')
          added.push(url)
        },
      },
      [
        {
          url: 'https://seen.example/',
          title: '',
          visitCount: 3,
          lastVisitMs: 1,
        },
        {
          url: 'https://new.example/',
          title: '',
          visitCount: 2,
          lastVisitMs: 1,
        },
        {
          url: 'https://fail.example/',
          title: '',
          visitCount: 1,
          lastVisitMs: 1,
        },
      ],
    )
    expect(counts).toEqual({ added: 1, skipped: 1, failed: 1 })
    expect(added).toEqual(['https://new.example/'])
  })
})
