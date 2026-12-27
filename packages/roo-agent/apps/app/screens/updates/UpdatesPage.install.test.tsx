/**
 * The real updates page and hook over a scripted agent server: what a person
 * sees between pressing Install and Roo closing.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://127.0.0.1:1',
    isLoading: false,
    error: null,
  }),
}))
mock.module('@/lib/updates/update-notice-storage', () => ({
  updateNoticeStorage: { getValue: async () => null, setValue: async () => {} },
}))

/** The server's warning about downloads, until it is accepted. */
let downloads: string | null = null
let busy = false
let lastResult: { result: string; reason: string; at: string } | null = null
let latestVersion = '0.0.201'
let downloadPhase = 'ready'
let downloadVersion: string | null = '0.0.201'
let installerGone = false
let oldDownloadFinishes = false
/** Every request that starts an install, as its query. */
let installs: string[] = []
let downloadsRequested = 0

function updateStatus() {
  if (
    oldDownloadFinishes &&
    downloadPhase === 'downloading' &&
    downloadVersion !== latestVersion
  ) {
    downloadPhase = 'ready'
  }
  return {
    current: '0.0.200',
    latest: latestVersion,
    available: true,
    asset: { name: `Roo-${latestVersion}-arm64.dmg`, size: 1 },
    download: {
      phase: downloadPhase,
      version: downloadVersion,
      received: 1,
      total: 2,
    },
    install: { supported: true, lastResult },
  }
}

globalThis.fetch = (async (input: string) => {
  const url = new URL(input)
  if (url.pathname === '/updates/install') {
    installs.push(url.search)
    if (installerGone) {
      downloadPhase = 'failed'
      return Response.json(
        {
          error:
            'The downloaded installer no longer verifies; download it again.',
        },
        { status: 409 },
      )
    }
    if (downloads && !url.searchParams.has('downloads')) {
      return Response.json(
        { error: downloads, downloads: true },
        { status: 409 },
      )
    }
    return busy && !url.searchParams.has('force')
      ? Response.json(
          { error: 'Roo is busy with a task. Let it finish, then install.' },
          { status: 409 },
        )
      : Response.json({ started: true, platform: 'darwin' })
  }
  if (url.pathname === '/updates/download') {
    downloadsRequested++
    downloadPhase = 'downloading'
    downloadVersion = downloadsRequested === 1 ? '0.0.201' : latestVersion
    return Response.json(updateStatus(), { status: 202 })
  }
  return Response.json(updateStatus())
}) as unknown as typeof fetch

// Loaded only now: without a window the query library never polls.
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { createRoot } = await import('react-dom/client')
const { UpdatesPage } = await import('./UpdatesPage')

let unmount = async () => {}
const text = () => dom.document.body.textContent ?? ''
const button = (label: string) =>
  [...dom.document.querySelectorAll('button')].find((item) =>
    item.textContent?.includes(label),
  )

async function until(what: string, check: () => boolean, ms = 1000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (check()) return
    await act(() => Bun.sleep(20))
  }
  throw new Error(`No ${what} in: ${text()}`)
}

async function press(label: string) {
  await until(label, () => Boolean(button(label)))
  await act(async () => {
    button(label)?.dispatchEvent(
      new dom.window.Event('click', { bubbles: true }),
    )
  })
}

beforeEach(async () => {
  downloads = null
  busy = false
  lastResult = null
  latestVersion = '0.0.201'
  downloadPhase = 'ready'
  downloadVersion = '0.0.201'
  installerGone = false
  oldDownloadFinishes = false
  installs = []
  downloadsRequested = 0
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(UpdatesPage),
      ),
    ),
  )
  unmount = async () => {
    await act(async () => root.unmount())
    client.clear()
    container.remove()
  }
})

afterEach(() => unmount())

describe('installing from the updates page', () => {
  it('notices by itself that an install failed while Roo stayed open', async () => {
    await press('Install and restart')
    await until('progress', () => text().includes('Installing…'))
    expect(button('Install and restart')).toBeUndefined()
    lastResult = {
      result: 'failed',
      reason: 'not enough free space',
      at: new Date().toISOString(),
    }
    await until('reason', () => text().includes('not enough free space'), 4000)
    expect(text()).not.toContain('Installing…')
    expect(button('Install and restart')).toBeDefined()
  })

  it('notices a new failed result even when its time is older than the start', async () => {
    await press('Install and restart')
    await until('progress', () => text().includes('Installing…'))
    lastResult = {
      result: 'failed',
      reason: 'not enough free space',
      at: '2026-12-26T00:00:00Z',
    }
    await until('reason', () => text().includes('not enough free space'), 4000)
    expect(text()).not.toContain('Installing…')
    expect(button('Install and restart')).toBeDefined()
  })

  it('says that a running download would stop before it installs', async () => {
    downloads = "A download isn't finished and would stop."
    await press('Install and restart')
    await until('warning', () => text().includes(downloads as string))
    expect(text()).not.toContain('Installing…')
    await press('Install anyway')
    await until('progress', () => text().includes('Installing…'))
    expect(installs).toEqual(['', '?downloads=stop'])
  })

  it('still asks about a busy agent after the downloads were accepted', async () => {
    downloads = "A download isn't finished and would stop."
    busy = true
    await press('Install and restart')
    await until('warning', () => text().includes(downloads as string))
    await press('Install anyway')
    await until('busy', () => text().includes('Roo is busy with a task.'))
    await press('Install anyway')
    await until('progress', () => text().includes('Installing…'))
    expect(installs).toEqual(['', '?downloads=stop', '?downloads=stop&force=1'])
  })

  it('downloads the newer release when one appears during the download', async () => {
    downloadPhase = 'idle'
    downloadVersion = null
    await until('check enabled', () => {
      const check = button('Check now')
      return Boolean(check) && !check?.hasAttribute('disabled')
    })
    await press('Check now')
    await press('Download & install')
    await until('download started', () => text().includes('Downloading'))
    latestVersion = '0.0.202'
    await press('Check now')
    await until('newer release', () => text().includes('Roo 0.0.202'))
    expect(downloadsRequested).toBe(1)
    oldDownloadFinishes = true
    await until('second download', () => downloadsRequested === 2, 3000)
    expect(String(downloadVersion)).toBe('0.0.202')
  })

  it('offers the download again when the installer is gone', async () => {
    installerGone = true
    await press('Install and restart')
    await until('installer error', () => text().includes('no longer verifies'))
    await until('download button', () => Boolean(button('Download & install')))
    expect(installs).toEqual([''])
    await press('Download & install')
    await until('download request', () => downloadsRequested === 1)
  })

  it('asks about a download that began while the agent was busy', async () => {
    busy = true
    await press('Install and restart')
    await until('busy', () => text().includes('Roo is busy with a task.'))
    downloads = "A download isn't finished and would stop."
    await press('Install anyway')
    await until('warning', () => text().includes(downloads as string))
    await press('Install anyway')
    await until('progress', () => text().includes('Installing…'))
    expect(installs).toEqual(['', '?force=1', '?downloads=stop&force=1'])
  })
})
