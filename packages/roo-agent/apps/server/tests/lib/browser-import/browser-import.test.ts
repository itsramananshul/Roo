import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseBinaryPlist } from '../../../src/lib/browser-import/binary-plist'
import { BrowserImportService } from '../../../src/lib/browser-import/browser-import-service'
import {
  decryptChromiumValue,
  deriveChromiumKey,
} from '../../../src/lib/browser-import/chromium-crypto'
import {
  buildPasswordCsvFiles,
  PasswordExportFiles,
} from '../../../src/lib/browser-import/password-csv'
import {
  encodeBinaryPlist,
  encryptChromiumValue,
  FAKE_SAFE_STORAGE_SECRET,
  writeChromiumProfile,
  writeLocalState,
  writeSafari,
} from './fixtures'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const EDGE = 'Library/Application Support/Microsoft Edge'
const OPERA = 'Library/Application Support/com.operasoftware.Opera'
const NOW = Date.now()

function edgeBookmarks() {
  return {
    roots: {
      bookmark_bar: {
        type: 'folder',
        children: [
          { type: 'url', name: 'Example', url: 'https://example.com/' },
          {
            type: 'folder',
            name: 'Work',
            children: [
              { type: 'url', name: 'Docs', url: 'https://docs.example.com/' },
            ],
          },
        ],
      },
      other: {
        type: 'folder',
        children: [
          { type: 'url', name: 'Later', url: 'https://later.example.com/' },
        ],
      },
      synced: { type: 'folder', children: [] },
    },
  }
}

function setup(keychain: Record<string, string> = {}) {
  const home = tempDir('roo-import-home-')
  const passwordDir = tempDir('roo-import-pw-')
  const asked: string[] = []
  const service = new BrowserImportService({
    home,
    // The fixtures use the macOS layout; never fall back to real folders.
    platform: 'darwin',
    env: {},
    keychain: async (name) => {
      asked.push(name)
      return keychain[name] ?? null
    },
    passwordFiles: new PasswordExportFiles(passwordDir, 60_000),
  })
  return { home, passwordDir, service, asked }
}

describe('Chromium crypto', () => {
  it('decrypts v10 values and rejects a wrong key', () => {
    const value = encryptChromiumValue('hunter2 ü')
    expect(
      decryptChromiumValue(value, deriveChromiumKey(FAKE_SAFE_STORAGE_SECRET)),
    ).toBe('hunter2 ü')
    expect(decryptChromiumValue(value, deriveChromiumKey('wrong'))).toBeNull()
    expect(
      decryptChromiumValue(
        Buffer.from('v11xxxxxxxxxxxxxxxx'),
        deriveChromiumKey('x'),
      ),
    ).toBeNull()
  })
})

describe('binary plist', () => {
  it('round-trips the shapes Safari uses', () => {
    const decoded = parseBinaryPlist(
      encodeBinaryPlist({
        a: 'text',
        b: ['x', 42, true],
        c: { d: 'Ünïcode ✓' },
      }),
    )
    expect(decoded).toEqual({
      a: 'text',
      b: ['x', 42, true],
      c: { d: 'Ünïcode ✓' },
    })
  })

  it('rejects damaged input', () => {
    expect(() =>
      parseBinaryPlist(new TextEncoder().encode('bplist00 garbage')),
    ).toThrow()
    expect(() => parseBinaryPlist(new TextEncoder().encode('<?xml'))).toThrow()
  })
})

describe('BrowserImportService', () => {
  it('lists profiles with names and the path that imports each data type', async () => {
    const { home, service } = setup()
    writeLocalState(join(home, EDGE), {
      Default: 'Personal',
      'Profile 1': 'Work',
    })
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      bookmarks: edgeBookmarks(),
    })
    writeChromiumProfile(join(home, EDGE, 'Profile 1'), {
      history: [
        { url: 'https://a.example/', title: 'A', visits: 1, lastVisitMs: NOW },
      ],
    })
    // Opera keeps its single profile at the root of its folder.
    writeChromiumProfile(join(home, OPERA), { bookmarks: edgeBookmarks() })
    writeChromiumProfile(
      join(home, 'Library/Application Support/Google/Chrome/Default'),
      {
        bookmarks: edgeBookmarks(),
      },
    )

    const sources = await service.listSources()
    const byId = Object.fromEntries(sources.map((s) => [s.id, s]))

    expect(Object.keys(byId).sort()).toEqual([
      'chrome:Default',
      'edge:Default',
      'edge:Profile 1',
      'opera:.',
    ])
    expect(byId['edge:Default']?.profileName).toBe('Personal')
    expect(byId['edge:Default']?.importFolderTitle).toBe(
      'Imported from Microsoft Edge (Personal)',
    )
    expect(byId['opera:.']?.importFolderTitle).toBe('Imported from Opera')
    expect(byId['edge:Default']?.data.bookmarks).toEqual({
      available: true,
      method: 'roo',
    })
    expect(byId['edge:Default']?.data.history.available).toBe(false)
    expect(byId['chrome:Default']?.data.passwords.method).toBe('builtin')
  })

  it('keeps profiles with the same name apart', async () => {
    const { home, service } = setup()
    writeLocalState(join(home, EDGE), {
      Default: 'Personal',
      'Profile 1': 'Personal',
    })
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      bookmarks: edgeBookmarks(),
    })
    writeChromiumProfile(join(home, EDGE, 'Profile 1'), {
      bookmarks: edgeBookmarks(),
    })

    const sources = await service.listSources()
    const first = sources.find((source) => source.id === 'edge:Default')
    const second = sources.find((source) => source.id === 'edge:Profile 1')

    expect(first?.profileName).toBe('Personal')
    expect(second?.profileName).toBe('Personal (Profile 1)')
    expect(first?.importFolderTitle).toBe(
      'Imported from Microsoft Edge (Personal)',
    )
    expect(second?.importFolderTitle).toBe(
      'Imported from Microsoft Edge (Personal (Profile 1))',
    )
    // Both used to go into this one; the page looks there first.
    expect(first?.earlierFolderTitle).toBeUndefined()
    expect(second?.earlierFolderTitle).toBe(
      'Imported from Microsoft Edge (Personal)',
    )
  })

  it('keeps a renamed profile apart from one already called that', async () => {
    const { home, service } = setup()
    const names = {
      Default: 'Personal',
      'Profile 1': 'Personal',
      'Profile 2': 'Personal (Profile 1)',
    }
    writeLocalState(join(home, EDGE), names)
    for (const id of Object.keys(names)) {
      writeChromiumProfile(join(home, EDGE, id), { bookmarks: edgeBookmarks() })
    }
    const titles = (await service.listSources()).map(
      (source) => source.importFolderTitle,
    )
    expect(titles).toHaveLength(3)
    expect(new Set(titles).size).toBe(3)
    expect(titles).toContain(
      'Imported from Microsoft Edge (Personal (Profile 1))',
    )
  })

  it('reads Chromium bookmarks with the bar at the top', async () => {
    const { home, service } = setup()
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      bookmarks: edgeBookmarks(),
    })
    expect(await service.readBookmarks('edge:Default')).toEqual([
      { title: 'Example', url: 'https://example.com/' },
      {
        title: 'Work',
        children: [{ title: 'Docs', url: 'https://docs.example.com/' }],
      },
      {
        title: 'Other bookmarks',
        children: [{ title: 'Later', url: 'https://later.example.com/' }],
      },
    ])
  })

  it('imports Opera speed dials, unsorted and all bookmarks folders', async () => {
    const { home, service } = setup()
    const url = (name: string, href: string) => ({
      type: 'url',
      name,
      url: href,
    })
    writeChromiumProfile(join(home, OPERA), {
      bookmarks: {
        roots: {
          bookmark_bar: { type: 'folder', children: [] },
          custom_root: {
            speedDial: {
              type: 'folder',
              name: 'Speed Dials',
              children: [
                {
                  type: 'folder',
                  name: 'Group',
                  children: [url('Amazon', 'https://amazon.example/')],
                },
              ],
            },
            trash: {
              type: 'folder',
              name: 'Trash',
              children: [url('Deleted', 'https://deleted.example/')],
            },
            unsorted: {
              type: 'folder',
              name: 'Unsorted bookmarks',
              children: [url('Later', 'https://later.example/')],
            },
            userRoot: {
              type: 'folder',
              name: 'All bookmarks',
              children: [url('All', 'https://all.example/')],
            },
          },
          other: { type: 'folder', children: [] },
          synced: { type: 'folder', children: [] },
        },
      },
    })
    expect(await service.readBookmarks('opera:.')).toEqual([
      {
        title: 'Speed Dials',
        children: [
          {
            title: 'Group',
            children: [{ title: 'Amazon', url: 'https://amazon.example/' }],
          },
        ],
      },
      {
        title: 'Unsorted bookmarks',
        children: [{ title: 'Later', url: 'https://later.example/' }],
      },
      {
        title: 'All bookmarks',
        children: [{ title: 'All', url: 'https://all.example/' }],
      },
    ])
  })

  it('reads recent, visible web history ordered by visits', async () => {
    const { home, service } = setup()
    const day = 86_400_000
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      history: [
        {
          url: 'https://often.example/',
          title: 'Often',
          visits: 30,
          lastVisitMs: NOW - day,
        },
        {
          url: 'https://once.example/',
          title: 'Once',
          visits: 1,
          lastVisitMs: NOW - 2 * day,
        },
        {
          url: 'https://old.example/',
          title: 'Old',
          visits: 99,
          lastVisitMs: NOW - 200 * day,
        },
        {
          url: 'chrome://settings/',
          title: 'Settings',
          visits: 50,
          lastVisitMs: NOW,
        },
        {
          url: 'https://hidden.example/',
          title: 'Hidden',
          visits: 50,
          lastVisitMs: NOW,
          hidden: 1,
        },
      ],
    })
    const entries = await service.readHistory('edge:Default')
    expect(entries.map((e) => e.url)).toEqual([
      'https://often.example/',
      'https://once.example/',
    ])
    expect(Math.abs((entries[0]?.lastVisitMs ?? 0) - (NOW - day))).toBeLessThan(
      5,
    )
  })

  it('decrypts passwords into a private CSV and skips what it cannot use', async () => {
    const { home, service, asked } = setup({
      'Microsoft Edge Safe Storage': FAKE_SAFE_STORAGE_SECRET,
    })
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      logins: [
        {
          url: 'https://site.example/login',
          username: 'ada',
          password: encryptChromiumValue('p,"w"\nx'),
        },
        {
          url: 'https://other.example/',
          username: 'bob',
          password: encryptChromiumValue('secret'),
        },
        {
          url: 'https://never.example/',
          username: 'x',
          password: encryptChromiumValue('x'),
          blacklisted: 1,
        },
        {
          url: 'android://hash@com.app/',
          username: 'c',
          password: encryptChromiumValue('y'),
        },
        {
          url: 'https://bad.example/',
          username: 'd',
          password: encryptChromiumValue('z', 'other-key'),
        },
      ],
    })

    const result = await service.exportPasswords('edge:Default')
    expect(asked).toEqual(['Microsoft Edge Safe Storage'])
    expect(result.count).toBe(2)
    expect(result.skipped).toBe(2)
    expect(result.files).toHaveLength(1)
    const file = result.files[0] as string
    // POSIX modes; password-export-rights.test.ts checks the ones of Windows.
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(result.directory).mode & 0o777).toBe(0o700)
    }
    expect(readFileSync(file, 'utf8')).toBe(
      'name,url,username,password,note\n' +
        'site.example,https://site.example/login,ada,"p,""w""\nx",\n' +
        'other.example,https://other.example/,bob,secret,\n',
    )

    expect(await service.passwordFiles.clear()).toBe(1)
    expect(() => statSync(result.directory)).toThrow()
  })

  it('reports a denied Keychain prompt without writing anything', async () => {
    const { home, service, passwordDir } = setup()
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      logins: [
        {
          url: 'https://a.example/',
          username: 'a',
          password: encryptChromiumValue('b'),
        },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      {
        code: 'keychain-denied',
      },
    )
    const { readdirSync } = await import('node:fs')
    expect(readdirSync(passwordDir)).toEqual([])
  })

  it('ignores blank password rows when checking the Keychain key', async () => {
    const { home, service, asked } = setup({
      'Microsoft Edge Safe Storage': 'wrong-secret',
    })
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      logins: [
        {
          url: 'https://a.example/',
          username: 'a',
          password: encryptChromiumValue('b'),
        },
        {
          url: 'https://blank.example/',
          username: '',
          password: null,
        },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      { code: 'keychain-denied' },
    )
    expect(asked).toEqual(['Microsoft Edge Safe Storage'])
  })

  it('tries the next Keychain key after a blank row', async () => {
    const { home, service, asked } = setup({
      'Comet Safe Storage': 'wrong-secret',
      'Perplexity Safe Storage': FAKE_SAFE_STORAGE_SECRET,
    })
    writeChromiumProfile(
      join(home, 'Library/Application Support/Comet/Default'),
      {
        logins: [
          {
            url: 'https://a.example/',
            username: 'a',
            password: encryptChromiumValue('b'),
          },
          {
            url: 'https://blank.example/',
            username: '',
            password: null,
          },
        ],
      },
    )
    const result = await service.exportPasswords('comet:Default')
    expect(result.count).toBe(1)
    expect(asked).toEqual(['Comet Safe Storage', 'Perplexity Safe Storage'])
  })

  it('still says there are no passwords when every row is blank', async () => {
    const { home, service, asked } = setup({
      'Microsoft Edge Safe Storage': FAKE_SAFE_STORAGE_SECRET,
    })
    writeChromiumProfile(join(home, EDGE, 'Default'), {
      logins: [
        { url: 'https://a.example/', username: 'a', password: null },
        { url: 'https://b.example/', username: 'b', password: Buffer.alloc(0) },
      ],
    })
    await expect(service.exportPasswords('edge:Default')).rejects.toMatchObject(
      { code: 'no-passwords' },
    )
    expect(asked).toEqual([])
  })

  it('refuses sources it did not detect and data types it does not import', async () => {
    const { home, service } = setup()
    writeChromiumProfile(
      join(home, 'Library/Application Support/Google/Chrome/Default'),
      {
        bookmarks: edgeBookmarks(),
      },
    )
    await expect(service.readBookmarks('edge:../../etc')).rejects.toMatchObject(
      {
        code: 'unknown-source',
      },
    )
    await expect(service.readBookmarks('chrome:Default')).rejects.toMatchObject(
      {
        code: 'not-imported-here',
      },
    )
  })

  it('reads Safari bookmarks and history', async () => {
    const { home, service } = setup()
    const day = 86_400_000
    writeSafari(join(home, 'Library/Safari'), {
      bookmarks: {
        WebBookmarkType: 'WebBookmarkTypeList',
        Children: [
          { WebBookmarkType: 'WebBookmarkTypeProxy', Title: 'History' },
          {
            WebBookmarkType: 'WebBookmarkTypeList',
            Title: 'BookmarksBar',
            Children: [
              {
                WebBookmarkType: 'WebBookmarkTypeLeaf',
                URLString: 'https://fav.example/',
                URIDictionary: { title: 'Fav' },
              },
            ],
          },
          {
            WebBookmarkType: 'WebBookmarkTypeList',
            Title: 'BookmarksMenu',
            Children: [
              {
                WebBookmarkType: 'WebBookmarkTypeLeaf',
                URLString: 'https://menu.example/',
                URIDictionary: { title: 'Menu' },
              },
            ],
          },
          {
            WebBookmarkType: 'WebBookmarkTypeList',
            Title: 'com.apple.ReadingList',
            Children: [],
          },
        ],
      },
      history: [
        {
          url: 'https://s.example/',
          title: 'Latest title',
          visits: 5,
          lastVisitMs: NOW - day,
        },
        {
          url: 'https://stale.example/',
          title: 'Stale',
          visits: 9,
          lastVisitMs: NOW - 400 * day,
        },
      ],
    })

    const [safari] = await service.listSources()
    expect(safari?.id).toBe('safari:default')
    expect(safari?.data.passwords.method).toBe('manual')
    expect(await service.readBookmarks('safari:default')).toEqual([
      { title: 'Fav', url: 'https://fav.example/' },
      {
        title: 'Bookmarks menu',
        children: [{ title: 'Menu', url: 'https://menu.example/' }],
      },
    ])
    const history = await service.readHistory('safari:default')
    expect(history).toHaveLength(1)
    expect(history[0]?.title).toBe('Latest title')
    expect(Math.abs((history[0]?.lastVisitMs ?? 0) - (NOW - day))).toBeLessThan(
      5,
    )
  })

  it('flags Safari for Full Disk Access when macOS refuses the folder', async () => {
    // chmod 000 can't lock a folder on Windows (or for root).
    if (process.platform === 'win32' || process.getuid?.() === 0) return
    const { home, service } = setup()
    const safari = join(home, 'Library/Safari')
    writeSafari(safari, { history: [] })
    chmodSync(safari, 0o000)
    try {
      const sources = await service.listSources()
      expect(sources[0]?.accessProblem).toBe('full-disk-access-required')
      await expect(service.readHistory('safari:default')).rejects.toMatchObject(
        {
          problem: 'full-disk-access-required',
        },
      )
    } finally {
      chmodSync(safari, 0o700)
    }
  })
})

describe('password CSV files', () => {
  it('splits large exports under the importer limits', () => {
    const logins = Array.from({ length: 3500 }, (_, i) => ({
      url: `https://site${i}.example/`,
      username: `user${i}`,
      password: `pw${i}`,
    }))
    const files = buildPasswordCsvFiles(logins)
    expect(files.length).toBeGreaterThan(1)
    for (const body of files) {
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(145 * 1024)
      expect(body.trim().split('\n').length - 1).toBeLessThanOrEqual(3000)
    }
    const rows = files.reduce(
      (n, body) => n + body.trim().split('\n').length - 1,
      0,
    )
    expect(rows).toBe(3500)
  })

  it('sweeps folders a previous run left behind', async () => {
    const base = tempDir('roo-import-sweep-')
    const first = new PasswordExportFiles(base, 60_000)
    const { directory } = await first.write('Brave', [
      { url: 'https://a.example/', username: 'a', password: 'b' },
    ])
    await new PasswordExportFiles(base, 60_000).sweepLeftovers()
    expect(() => statSync(directory)).toThrow()
  })
})
