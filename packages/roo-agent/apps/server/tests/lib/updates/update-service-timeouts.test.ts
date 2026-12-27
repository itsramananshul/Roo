import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UpdateService } from '../../../src/lib/updates/update-service'

const PAYLOAD = new Uint8Array(1024).map((_, i) => (i * 17) % 251)
const PAYLOAD_SHA = createHash('sha256').update(PAYLOAD).digest('hex')
const HALF = PAYLOAD.slice(0, PAYLOAD.byteLength / 2)

let latest = 'ok'
let download = 'ok'
let latestRequests = 0
const pending: Array<() => void> = []

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/repos/owner/roo/releases/latest') {
      latestRequests++
      if (latest === 'hang') {
        return new Promise<Response>((resolve) => {
          pending.push(() => resolve(new Response('{}')))
        })
      }
      const path =
        download === 'hang-headers'
          ? '/dl/hang-headers'
          : download === 'hang-body'
            ? '/dl/hang-body'
            : '/dl/ok'
      return Response.json({
        tag_name: 'v0.0.170',
        name: 'Roo v0.0.170',
        body: '',
        html_url: 'https://github.com/owner/roo/releases/tag/v0.0.170',
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: 'Roo-0.0.170-arm64.dmg',
            size: PAYLOAD.byteLength,
            digest: `sha256:${PAYLOAD_SHA}`,
            browser_download_url: `http://127.0.0.1:${server.port}${path}`,
          },
        ],
      })
    }
    if (url.pathname === '/dl/hang-headers') {
      return new Promise<Response>((resolve) => {
        pending.push(() => resolve(new Response(PAYLOAD)))
      })
    }
    if (url.pathname === '/dl/hang-body') {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(HALF)
          },
        }),
      )
    }
    if (url.pathname === '/dl/ok') return new Response(PAYLOAD)
    return new Response('not found', { status: 404 })
  },
})

afterAll(() => server.stop(true))

afterEach(() => {
  latest = 'ok'
  download = 'ok'
  latestRequests = 0
  for (const resolve of pending.splice(0)) resolve()
})

const API = `http://127.0.0.1:${server.port}`

function makeService() {
  const updatesDir = mkdtempSync(join(tmpdir(), 'roo-updates-'))
  const service = new UpdateService({
    serverVersion: '0.0.169',
    repo: 'owner/roo',
    apiBase: API,
    platform: 'darwin',
    arch: 'arm64',
    updatesDir,
    bundlePath: null,
    allowLoopbackHttp: true,
    spawner: () => {},
    env: {},
    requestTimeoutMs: 100,
    downloadStallTimeoutMs: 100,
  })
  return { service, updatesDir }
}

async function within<T>(promise: Promise<T>, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${ms}ms`)),
          ms,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function until(check: () => boolean, ms = 1000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (check()) return
    await Bun.sleep(5)
  }
  throw new Error('condition not met')
}

describe('update timeouts', () => {
  it('gives up on a GitHub check that never answers', async () => {
    latest = 'hang'
    const { service } = makeService()
    const status = await within(service.getStatus())
    expect(status.available).toBeNull()
    expect(status.latest).toBeNull()
    expect(status.errorKind).toBe('offline')
    expect(status.error).toContain('Could not reach GitHub')
  })

  it('remembers a timed-out check so the next status does not hang again', async () => {
    latest = 'hang'
    const { service } = makeService()
    const first = await within(service.getStatus())
    expect(first.errorKind).toBe('offline')
    expect(latestRequests).toBe(1)
    latest = 'ok'
    const cached = await within(service.getStatus())
    expect(cached.available).toBeNull()
    expect(latestRequests).toBe(1)
    const refreshed = await within(service.getStatus({ refresh: true }))
    expect(refreshed.available).toBe(true)
    expect(latestRequests).toBe(2)
  })

  it('starts a new check on refresh while one is stuck', async () => {
    latest = 'hang'
    const { service } = makeService()
    const first = service.getStatus()
    first.catch(() => {})
    await until(() => latestRequests >= 1)
    latest = 'ok'
    const refreshed = await within(service.getStatus({ refresh: true }))
    expect(refreshed.available).toBe(true)
    expect(refreshed.latest).toBe('0.0.170')
    const firstStatus = await within(first)
    expect(firstStatus.available).toBeNull()
    const again = await service.getStatus()
    expect(again.latest).toBe('0.0.170')
  })

  it('gives up when a download never sends headers', async () => {
    download = 'hang-headers'
    const { service, updatesDir } = makeService()
    await within(service.startDownload())
    await within(service.waitForDownload())
    const status = await service.getStatus()
    expect(status.download.phase).toBe('failed')
    expect(status.download.error).toBeTruthy()
    expect(readdirSync(updatesDir)).toEqual([])
  })

  it('gives up when a download stops sending data', async () => {
    download = 'hang-body'
    const { service, updatesDir } = makeService()
    await within(service.startDownload())
    await within(service.waitForDownload())
    const status = await service.getStatus()
    expect(status.download.phase).toBe('failed')
    expect(status.download.error).toBeTruthy()
    expect(readdirSync(updatesDir)).toEqual([])
  })
})
