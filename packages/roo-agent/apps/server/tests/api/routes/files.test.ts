/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isOtherShare } from '@roo/browser-mcp/documents/read-policy'
import { createFilesRoutes } from '../../../src/api/routes/files'

let root = ''
let outputDir = ''
let app: ReturnType<typeof createFilesRoutes>

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'roo-files-route-')))
  outputDir = join(root, 'tool-output')
  mkdirSync(join(outputDir, 'download-abc'), { recursive: true })
  writeFileSync(join(outputDir, 'report.pdf'), '%PDF-1.4 test')
  writeFileSync(
    join(outputDir, 'download-abc', 'Statement March.csv'),
    'a,b\n1,2',
  )
  writeFileSync(
    join(
      outputDir,
      'snapshot-1765000000000-0f8fad5b-d9cb-469f-a165-70867728950e.txt',
    ),
    'dump',
  )
  writeFileSync(
    join(outputDir, 'page.html'),
    '<script>fetch("/memory")</script>',
  )
  writeFileSync(join(root, 'secret.txt'), 'outside')
  symlinkSync(join(root, 'secret.txt'), join(outputDir, 'link.txt'))
  const now = Date.now() / 1000
  utimesSync(join(outputDir, 'report.pdf'), now - 60, now - 60)
  utimesSync(
    join(outputDir, 'download-abc', 'Statement March.csv'),
    now + 60,
    now + 60,
  )
  app = createFilesRoutes({ getOutputDir: async () => outputDir })
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('GET /files', () => {
  it('lists generated files and tool downloads newest first, without symlinks', async () => {
    const response = await app.request('/')
    expect(response.status).toBe(200)
    const { files } = (await response.json()) as {
      files: Array<{
        name: string
        path: string
        kind: string
        mediaType: string
        size: number
      }>
    }
    expect(files[0]).toMatchObject({
      name: 'Statement March.csv',
      path: join(outputDir, 'download-abc', 'Statement March.csv'),
      kind: 'download',
      mediaType: 'text/csv',
      size: 7,
    })
    const byName = new Map(files.map((file) => [file.name, file]))
    expect(byName.get('report.pdf')?.kind).toBe('document')
    expect(byName.get('report.pdf')?.mediaType).toBe('application/pdf')
    expect(
      byName.get(
        'snapshot-1765000000000-0f8fad5b-d9cb-469f-a165-70867728950e.txt',
      )?.kind,
    ).toBe('capture')
    expect(byName.has('link.txt')).toBe(false)
  })

  it('does not list an unfinished .crdownload file', async () => {
    const partial = join(outputDir, 'download-abc', 'slow big.zip.crdownload')
    writeFileSync(partial, 'partial')
    try {
      const response = await app.request('/')
      const { files } = (await response.json()) as {
        files: Array<{ name: string }>
      }
      expect(files.map((file) => file.name)).not.toContain(
        'slow big.zip.crdownload',
      )
    } finally {
      rmSync(partial, { force: true })
    }
  })

  it('marks crawl state and mac-apps screenshots as captures', async () => {
    const crawl = join(outputDir, 'crawl-0123456789abcdef.state.json')
    const appsDir = join(outputDir, 'mac-apps')
    const shot = join(appsDir, 'screenshot-1798267179416.jpg')
    mkdirSync(appsDir, { recursive: true })
    writeFileSync(crawl, '{}')
    writeFileSync(shot, 'jpg')
    try {
      const response = await app.request('/')
      const { files } = (await response.json()) as {
        files: Array<{ name: string; kind: string }>
      }
      const byName = new Map(files.map((file) => [file.name, file.kind]))
      expect(byName.get('crawl-0123456789abcdef.state.json')).toBe('capture')
      expect(byName.get('screenshot-1798267179416.jpg')).toBe('capture')
    } finally {
      rmSync(crawl, { force: true })
      rmSync(shot, { force: true })
      rmSync(appsDir, { recursive: true, force: true })
    }
  })

  it('still lists documents and downloads behind 500 newer captures', async () => {
    const busyDir = join(root, 'busy')
    mkdirSync(join(busyDir, 'download-abc'), { recursive: true })
    const old = Date.now() / 1000 - 3600
    for (const name of ['report.pdf', join('download-abc', 'data.csv')]) {
      writeFileSync(join(busyDir, name), 'x')
      utimesSync(join(busyDir, name), old, old)
    }
    for (let i = 0; i < 501; i++) {
      const id = String(i).padStart(12, '0')
      writeFileSync(
        join(
          busyDir,
          `snapshot-1765000000000-0f8fad5b-d9cb-469f-a165-${id}.txt`,
        ),
        'x',
      )
    }
    const response = await createFilesRoutes({
      getOutputDir: async () => busyDir,
    }).request('/')
    const { files } = (await response.json()) as {
      files: Array<{ name: string; kind: string }>
    }
    const visible = files.filter((file) => file.kind !== 'capture')
    expect(visible.map((file) => file.name).sort()).toEqual([
      'data.csv',
      'report.pdf',
    ])
    expect(files).toHaveLength(502)
  })
})

describe('GET /files/raw', () => {
  it('streams a file with its content type', async () => {
    const path = join(outputDir, 'report.pdf')
    const response = await app.request(`/raw?path=${encodeURIComponent(path)}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('content-disposition')).toStartWith('inline;')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).toBe('%PDF-1.4 test')
  })

  it('adds an attachment disposition with download=1', async () => {
    const path = join(outputDir, 'download-abc', 'Statement March.csv')
    const response = await app.request(
      `/raw?path=${encodeURIComponent(path)}&download=1`,
    )
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="Statement March.csv"; filename*=UTF-8''Statement%20March.csv`,
    )
  })

  it('sandboxes active content so it cannot script the local API', async () => {
    const path = join(outputDir, 'page.html')
    const response = await app.request(`/raw?path=${encodeURIComponent(path)}`)
    expect(response.headers.get('content-security-policy')).toStartWith(
      'sandbox;',
    )
  })

  it('refuses paths outside the output folder, traversal and symlink escapes', async () => {
    const outside = await app.request(
      `/raw?path=${encodeURIComponent(join(root, 'secret.txt'))}`,
    )
    expect(outside.status).toBe(403)
    const traversal = await app.request(
      `/raw?path=${encodeURIComponent(`${outputDir}/../secret.txt`)}`,
    )
    expect(traversal.status).toBe(403)
    const link = await app.request(
      `/raw?path=${encodeURIComponent(join(outputDir, 'link.txt'))}`,
    )
    expect(link.status).toBe(403)
    const relative = await app.request('/raw?path=report.pdf')
    expect(relative.status).toBe(400)
    const missing = await app.request(
      `/raw?path=${encodeURIComponent(join(outputDir, 'nope.pdf'))}`,
    )
    expect(missing.status).toBe(404)
  })
})

function pngBytes(width = 64, height = 48): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

describe('GET /files/picture', () => {
  it('serves a real picture loaded from its public address', async () => {
    const requested: string[] = []
    const route = createFilesRoutes({
      getOutputDir: async () => outputDir,
      fetchPicture: async (url) => {
        requested.push(url)
        return { status: 200, bytes: pngBytes(120, 80) }
      },
    })
    const response = await route.request(
      `/picture?url=${encodeURIComponent('https://example.com/cat.png')}`,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(requested).toEqual(['https://example.com/cat.png'])
    expect(new Uint8Array(await response.arrayBuffer()).byteLength).toBe(33)
  })

  it('refuses addresses that are not web pictures', async () => {
    for (const url of [
      'file:///C:/Users/me/cat.png',
      'data:image/png;base64,iVBORw0KGgo=',
      'not a url',
      'https://user:pass@example.com/cat.png',
    ]) {
      const response = await app.request(
        `/picture?url=${encodeURIComponent(url)}`,
      )
      expect(response.status).toBe(400)
    }
  })

  it('refuses addresses of this computer and the home network', async () => {
    for (const url of [
      'http://127.0.0.1:9311/files',
      'http://localhost/cat.png',
      'http://10.0.0.1/cat.png',
      'http://192.168.1.1/cat.png',
      'http://[::1]/cat.png',
      'http://[::ffff:127.0.0.1]/cat.png',
      'http://[::ffff:7f00:1]/cat.png',
      'http://2130706433/cat.png',
      'http://printer.local/cat.png',
    ]) {
      const response = await app.request(
        `/picture?url=${encodeURIComponent(url)}`,
      )
      expect(response.status).toBe(502)
    }
  })

  it('refuses an answer that is not a picture or an HTTP error', async () => {
    const notPicture = createFilesRoutes({
      getOutputDir: async () => outputDir,
      fetchPicture: async () => ({
        status: 200,
        bytes: new TextEncoder().encode('<svg></svg>'),
      }),
    })
    expect(
      (
        await notPicture.request(
          '/picture?url=https%3A%2F%2Fexample.com%2Fa.svg',
        )
      ).status,
    ).toBe(415)
    const failed = createFilesRoutes({
      getOutputDir: async () => outputDir,
      fetchPicture: async () => ({ status: 404, bytes: new Uint8Array() }),
    })
    expect(
      (await failed.request('/picture?url=https%3A%2F%2Fexample.com%2Fa.png'))
        .status,
    ).toBe(502)
  })
})

describe('on Windows', () => {
  it('refuses a share on another computer without looking it up', async () => {
    const windows = createFilesRoutes({
      getOutputDir: async () => outputDir,
      platform: 'win32',
    })
    for (const path of [
      '/\\host/share/x.png',
      '//host/share/x.png',
      '/\\?/UNC/host/share/x.png',
    ]) {
      const raw = await windows.request(`/raw?path=${encodeURIComponent(path)}`)
      expect(raw.status).toBe(403)
      const reveal = await windows.request('/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      expect(reveal.status).toBe(403)
    }
  })

  it('still serves an output folder that is itself on a share', () => {
    const root = '\\\\nas\\home\\me\\output'
    expect(isOtherShare(`${root}\\report.pdf`, root)).toBe(false)
    expect(isOtherShare('//NAS/home/me/output/report.pdf', root)).toBe(false)
    expect(isOtherShare('\\\\other\\home\\report.pdf', root)).toBe(true)
    expect(isOtherShare('C:\\out\\report.pdf', root)).toBe(false)
  })
})

describe('POST /files/reveal', () => {
  it('refuses a file outside the output folder', async () => {
    const response = await app.request('/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: join(root, 'secret.txt') }),
    })
    expect(response.status).toBe(403)
  })
})
