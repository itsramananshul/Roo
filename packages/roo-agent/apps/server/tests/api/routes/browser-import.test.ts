import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserImportRoutes } from '../../../src/api/routes/browser-import'
import { NATIVE_EXTENSION_ORIGIN } from '../../../src/api/utils/cors'
import { BrowserImportService } from '../../../src/lib/browser-import/browser-import-service'
import { PasswordExportFiles } from '../../../src/lib/browser-import/password-csv'
import {
  encryptChromiumValue,
  FAKE_SAFE_STORAGE_SECRET,
  writeChromiumProfile,
} from '../../lib/browser-import/fixtures'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function app(platform: NodeJS.Platform = 'darwin') {
  const home = mkdtempSync(join(tmpdir(), 'roo-import-route-home-'))
  const files = mkdtempSync(join(tmpdir(), 'roo-import-route-pw-'))
  dirs.push(home, files)
  writeChromiumProfile(
    join(
      home,
      'Library/Application Support/BraveSoftware/Brave-Browser/Default',
    ),
    {
      bookmarks: {
        roots: {
          bookmark_bar: {
            children: [{ type: 'url', name: 'A', url: 'https://a.example/' }],
          },
        },
      },
      logins: [
        {
          url: 'https://a.example/',
          username: 'u',
          password: encryptChromiumValue('pw'),
        },
      ],
    },
  )
  const opened: string[] = []
  const routes = createBrowserImportRoutes({
    platform,
    service: new BrowserImportService({
      home,
      // The fixtures use the macOS layout; never fall back to real folders.
      platform: 'darwin',
      env: {},
      keychain: async (name) =>
        name === 'Brave Safe Storage' ? FAKE_SAFE_STORAGE_SECRET : null,
      passwordFiles: new PasswordExportFiles(files, 60_000),
    }),
    openUrl: async (url) => {
      opened.push(url)
    },
  })
  return { routes, opened }
}

const ROO = NATIVE_EXTENSION_ORIGIN
const FOREIGN_EXTENSION = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
const LOCAL_PAGE = 'http://127.0.0.1:5173'

const post = (body: unknown, origin: string | null = ROO) => ({
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(origin ? { origin } : {}),
  },
  body: JSON.stringify(body),
})
const get = (origin: string | null = ROO) => ({
  headers: origin ? { origin } : undefined,
})

describe('/browser-import', () => {
  it('lists sources and returns bookmarks', async () => {
    const { routes } = app()
    const res = await routes.request('/sources', get())
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as {
      supported: boolean
      sources: Array<{ id: string }>
    }
    expect(body.supported).toBe(true)
    expect(body.sources.map((s) => s.id)).toEqual(['brave:Default'])

    const bookmarks = await routes.request(
      '/bookmarks',
      post({ sourceId: 'brave:Default' }),
    )
    expect(await bookmarks.json()).toEqual({
      bookmarks: [{ title: 'A', url: 'https://a.example/' }],
    })
  })

  it('reports no sources off macOS', async () => {
    const { routes } = app('linux')
    expect(await (await routes.request('/sources', get())).json()).toEqual({
      supported: false,
      sources: [],
    })
  })

  it("refuses every route to anything but Roo's own extension", async () => {
    const { routes, opened } = app()
    const body = { sourceId: 'brave:Default' }
    for (const origin of [FOREIGN_EXTENSION, LOCAL_PAGE, null]) {
      for (const [path, init] of [
        ['/sources', get(origin)],
        ['/bookmarks', post(body, origin)],
        ['/history', post(body, origin)],
        ['/passwords', post(body, origin)],
        ['/passwords/files', { ...get(origin), method: 'DELETE' }],
        ['/open-full-disk-access', { ...get(origin), method: 'POST' }],
      ] as const) {
        // Chrome sends no Origin on an extension page's GET; see below.
        if (origin === null && path === '/sources') continue
        const res = await routes.request(path, init)
        expect(res.status, `${origin} ${path}`).toBe(403)
      }
    }
    expect(opened).toEqual([])
  })

  it('lists sources for a GET without an Origin, as Chrome sends it from the extension', async () => {
    const { routes } = app()
    const res = await routes.request('/sources', get(null))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('only lets the extension export passwords, and never returns them', async () => {
    const { routes } = app()
    const page = await routes.request(
      '/passwords',
      post({ sourceId: 'brave:Default' }, LOCAL_PAGE),
    )
    expect(page.status).toBe(403)

    const res = await routes.request(
      '/passwords',
      post({ sourceId: 'brave:Default' }),
    )
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('"pw"')
    expect(JSON.parse(text)).toMatchObject({ count: 1, skipped: 0 })

    const cleared = await routes.request('/passwords/files', {
      ...get(),
      method: 'DELETE',
    })
    expect(await cleared.json()).toEqual({ removed: 1 })
  })

  it('deletes only the export named by Done', async () => {
    const home = mkdtempSync(join(tmpdir(), 'roo-import-route-home-'))
    const files = mkdtempSync(join(tmpdir(), 'roo-import-route-pw-'))
    dirs.push(home, files)
    const login = {
      url: 'https://a.example/',
      username: 'u',
      password: encryptChromiumValue('pw'),
    }
    writeChromiumProfile(
      join(home, 'Library/Application Support/Microsoft Edge/Default'),
      { logins: [login] },
    )
    writeChromiumProfile(
      join(
        home,
        'Library/Application Support/BraveSoftware/Brave-Browser/Default',
      ),
      { logins: [login] },
    )
    const routes = createBrowserImportRoutes({
      platform: 'darwin',
      service: new BrowserImportService({
        home,
        platform: 'darwin',
        env: {},
        keychain: async (name) =>
          name === 'Microsoft Edge Safe Storage' ||
          name === 'Brave Safe Storage'
            ? FAKE_SAFE_STORAGE_SECRET
            : null,
        passwordFiles: new PasswordExportFiles(files, 60_000),
      }),
      openUrl: async () => {},
    })
    const edge = (await (
      await routes.request('/passwords', post({ sourceId: 'edge:Default' }))
    ).json()) as { directory: string }
    const brave = (await (
      await routes.request('/passwords', post({ sourceId: 'brave:Default' }))
    ).json()) as { directory: string }

    const res = await routes.request(
      `/passwords/files?directory=${encodeURIComponent(edge.directory)}`,
      { ...get(), method: 'DELETE' },
    )
    expect(await res.json()).toEqual({ removed: 1 })
    expect(existsSync(edge.directory)).toBe(false)
    expect(existsSync(brave.directory)).toBe(true)

    const unknown = await routes.request(
      `/passwords/files?directory=${encodeURIComponent(join(files, 'not-ours'))}`,
      { ...get(), method: 'DELETE' },
    )
    expect(await unknown.json()).toEqual({ removed: 0 })
    expect(existsSync(brave.directory)).toBe(true)
  })

  it('answers unknown sources with 404', async () => {
    const { routes } = app()
    const res = await routes.request(
      '/history',
      post({ sourceId: 'edge:Default' }),
    )
    expect(res.status).toBe(404)
  })

  it('opens the Full Disk Access pane', async () => {
    const { routes, opened } = app()
    const res = await routes.request('/open-full-disk-access', {
      ...get(),
      method: 'POST',
    })
    expect(res.status).toBe(200)
    expect(opened).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    ])
  })
})
