import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserImportRoutes } from '../../../src/api/routes/browser-import'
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

const post = (body: unknown, origin?: string) => ({
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(origin ? { origin } : {}),
  },
  body: JSON.stringify(body),
})

describe('/browser-import', () => {
  it('lists sources and returns bookmarks', async () => {
    const { routes } = app()
    const res = await routes.request('/sources')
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
    expect(await (await routes.request('/sources')).json()).toEqual({
      supported: false,
      sources: [],
    })
  })

  it('only lets the extension export passwords, and never returns them', async () => {
    const { routes } = app()
    const page = await routes.request(
      '/passwords',
      post({ sourceId: 'brave:Default' }, 'http://127.0.0.1:5173'),
    )
    expect(page.status).toBe(403)

    const res = await routes.request(
      '/passwords',
      post(
        { sourceId: 'brave:Default' },
        'chrome-extension://abcdefghijklmnop',
      ),
    )
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('"pw"')
    expect(JSON.parse(text)).toMatchObject({ count: 1, skipped: 0 })

    const cleared = await routes.request('/passwords/files', {
      method: 'DELETE',
    })
    expect(await cleared.json()).toEqual({ removed: 1 })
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
      method: 'POST',
    })
    expect(res.status).toBe(200)
    expect(opened).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    ])
  })
})
