/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getToolOutputDir } from '@roo/browser-mcp/tool-output-dir'
import { ownFile } from '@roo/browser-mcp/tools/own-file'
import { APP_KEY_HEADER } from '@roo/shared/constants/app-key'
import { Hono } from 'hono'
import { KlavisService } from '../../../src/api/services/klavis'
import type { Env } from '../../../src/api/types'
import { NATIVE_EXTENSION_ORIGIN } from '../../../src/api/utils/cors'

mock.module('../../../src/lib/mcp-manager', () => ({
  humaniseInstallError: (err: unknown) => ({
    message: err instanceof Error ? err.message : String(err),
    status: 500,
  }),
  installInto: mock(async () => ({ success: true })),
  listAgents: mock(async () => []),
  uninstallFrom: mock(async () => ({ success: true })),
}))

const { createApiRoutes } = await import('../../../src/api/routes')

function createTestConfig() {
  return {
    port: 32123,
    version: '0.0.0-test',
    browser: {
      isCdpConnected: () => false,
    },
    browserSession: {},
    executionDir: '/tmp/roo-test',
    resourcesDir: '/tmp/roo-resources',
    aiSdkDevtoolsEnabled: false,
  } as never
}

function createTestApp(
  agentRoutes = new Hono<Env>(),
  onShutdown: () => void = () => {},
) {
  return createApiRoutes({
    agentRoutes,
    config: createTestConfig(),
    klavis: new KlavisService({ rooId: null }),
    onShutdown,
    tokenManager: null,
  })
}

const ROO_ORIGIN = 'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica'

/** Asks the whole server to quit a browser that has no downloads. */
async function askToQuit(
  headers: Record<string, string>,
  peer = '127.0.0.1',
  written = 'right',
) {
  const before = process.env.ROO_UPDATES_DIR
  const updates = mkdtempSync(join(tmpdir(), 'roo-quit-'))
  if (written) {
    writeFileSync(
      join(updates, 'quit-headers'),
      `Origin: ${ROO_ORIGIN}\nX-Roo-Quit-Secret: ${written}\n`,
    )
  }
  process.env.ROO_UPDATES_DIR = updates
  let quits = 0
  try {
    const app = createApiRoutes({
      agentRoutes: new Hono<Env>(),
      config: {
        ...(createTestConfig() as object),
        browserSession: {
          protocol: {
            Browser: {
              getProfiles: async () => ({ profiles: [] }),
              close: async () => quits++,
            },
            Target: { getTargets: async () => ({ targetInfos: [] }) },
          },
        },
      } as never,
      klavis: new KlavisService({ rooId: null }),
      onShutdown: () => {},
      tokenManager: null,
    })
    const response = await app.request(
      '/updates/quit',
      { method: 'POST', headers: { host: '127.0.0.1:32123', ...headers } },
      { server: { requestIP: () => ({ address: peer }) } } as never,
    )
    return { status: response.status, quits }
  } finally {
    if (before === undefined) delete process.env.ROO_UPDATES_DIR
    else process.env.ROO_UPDATES_DIR = before
    rmSync(updates, { recursive: true, force: true })
  }
}

const localServer = {
  server: {
    requestIP: () => ({ address: '127.0.0.1' }),
  },
} as never

describe('createApiRoutes', () => {
  it('mounts the canonical system health route', async () => {
    const response = await createTestApp().request('/system/health')

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      cdpConnected: false,
    })
  })

  it('keeps the health compatibility route', async () => {
    const response = await createTestApp().request('/health')

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      cdpConnected: false,
    })
  })

  it('mounts the canonical system shutdown route', async () => {
    const onShutdown = mock(() => {})
    const response = await createTestApp(undefined, onShutdown).request(
      '/system/shutdown',
      {
        method: 'POST',
      },
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: 'ok' })

    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(onShutdown).toHaveBeenCalledTimes(1)
  })

  it('keeps the shutdown compatibility route', async () => {
    const onShutdown = mock(() => {})
    const response = await createTestApp(undefined, onShutdown).request(
      '/shutdown',
      {
        method: 'POST',
      },
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: 'ok' })

    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(onShutdown).toHaveBeenCalledTimes(1)
  })

  it('preserves the OAuth unavailable fallback', async () => {
    const response = await createTestApp().request('/oauth/openai/status')

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: 'OAuth not available',
    })
  })

  it('mounts the MCP manager routes', async () => {
    const response = await createTestApp().request('/mcp-manager/agents')

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ agents: [] })
  })

  it('serves the tool catalogue for the settings UI', async () => {
    const response = await createTestApp().request('/mcp-manager/tools')

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      tools: { name: string; description: string }[]
    }
    const names = body.tools.map((tool) => tool.name)
    expect(names).toContain('navigate')
    expect(names).toContain('run')
    for (const tool of body.tools) {
      expect(typeof tool.name).toBe('string')
      expect(typeof tool.description).toBe('string')
    }
  })

  it('keeps injected agent routes behind app-origin auth', async () => {
    const agentRoutes = new Hono<Env>().post('/guard-check', (c) =>
      c.json({ ok: true }),
    )
    const app = createTestApp(agentRoutes)

    const blocked = await app.request('/agents/guard-check', {
      method: 'POST',
    })
    expect(blocked.status).toBe(403)

    const allowed = await app.request(
      '/agents/guard-check',
      {
        method: 'POST',
        headers: {
          Host: 'localhost',
          Origin: 'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl',
        },
      },
      localServer,
    )
    expect(allowed.status).toBe(200)
    await expect(allowed.json()).resolves.toEqual({ ok: true })
  })

  it('requires a trusted local app request before ACP chat dispatch', async () => {
    const body = JSON.stringify({
      target: {
        type: 'claude',
        agentId: '00000000-0000-4000-8000-000000000001',
      },
      conversationId: '00000000-0000-4000-8000-000000000002',
      message: 'run a command',
    })
    const app = createTestApp()

    const originless = await app.request('/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    expect(originless.status).toBe(403)

    const remote = await app.request(
      '/chat',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl',
        },
        body,
      },
      {
        server: { requestIP: () => ({ address: '192.168.1.20' }) },
      } as never,
    )
    expect(remote.status).toBe(403)
  })

  it('requires a trusted local app request before probing host agents', async () => {
    const response = await createTestApp().request('/acpx/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'claude' }),
    })

    expect(response.status).toBe(403)
  })

  // These rows hold provider API keys in the clear. The blanket
  // requireTrustedOrigin only rejects a request that carries a disallowed
  // Origin, so a request with none passes it and the prefix guard is the only
  // thing standing between another local process and the credentials.
  it('keeps provider credentials behind app-origin auth', async () => {
    const app = createTestApp()

    expect((await app.request('/providers')).status).toBe(403)
    expect(
      (
        await app.request('/providers', {}, {
          server: { requestIP: () => ({ address: '192.168.1.20' }) },
        } as never)
      ).status,
    ).toBe(403)
  })

  // /test-provider reuses a saved provider credential server-side and
  // /refine-prompt drives an outbound LLM call, so both must sit behind the same
  // app-origin auth as /providers, not just the blanket Origin check that a
  // request carrying no Origin slips past.
  it('keeps provider test and refine-prompt behind app-origin auth', async () => {
    const app = createTestApp()
    const body = JSON.stringify({ provider: 'openai-compatible', model: 'x' })

    for (const path of ['/test-provider', '/refine-prompt']) {
      const originless = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      expect(originless.status).toBe(403)

      const remote = await app.request(
        path,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl',
          },
          body,
        },
        {
          server: { requestIP: () => ({ address: '192.168.1.20' }) },
        } as never,
      )
      expect(remote.status).toBe(403)
    }
  })

  it('keeps scheduled job runs behind app-origin auth', async () => {
    const app = createTestApp()

    expect((await app.request('/scheduled-job-runs')).status).toBe(403)
    expect(
      (
        await app.request('/scheduled-job-runs/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runs: [] }),
        })
      ).status,
    ).toBe(403)
  })

  it('keeps scheduled jobs behind app-origin auth', async () => {
    const app = createTestApp()

    expect((await app.request('/scheduled-jobs')).status).toBe(403)
    expect(
      (
        await app.request('/scheduled-jobs/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobs: [] }),
        })
      ).status,
    ).toBe(403)
  })

  it('quits the browser for the install helper and for nobody else', async () => {
    const secret = { 'X-Roo-Quit-Secret': 'right' }
    const helper = { ...secret, origin: ROO_ORIGIN }
    expect(await askToQuit(helper)).toEqual({ status: 200, quits: 1 })

    const page = { ...helper, 'sec-fetch-site': 'cross-site' }
    const other = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const wrong = { ...helper, 'X-Roo-Quit-Secret': 'wrong' }
    const none = { ...helper, 'X-Roo-Quit-Secret': 'undefined' }
    for (const [who, headers, peer, written] of [
      ['no secret', { origin: helper.origin }],
      ['wrong secret', wrong],
      ['after the helper is done', helper, '127.0.0.1', ''],
      ['no install, no secret', { origin: helper.origin }, '127.0.0.1', ''],
      ['the word undefined', none, '127.0.0.1', ''],
      ['a web page', { ...page, origin: 'https://example.com' }],
      ['a local page', { ...page, origin: 'http://127.0.0.1' }],
      ["Roo's own panel", page],
      ['another extension', { ...helper, origin: other }],
      ['no origin', secret],
      ['a device on the network', helper, '192.168.1.20'],
    ] as [string, Record<string, string>, string?, string?][]) {
      const result = await askToQuit(headers, peer, written)
      expect([who, result]).toEqual([who, { status: 403, quits: 0 }])
    }
  })

  // DNS rebinding: a web page points its own host name at 127.0.0.1. Its GETs
  // are then same-origin, so they carry no Origin, but Host still names it.
  it('answers only requests addressed to this computer', async () => {
    const app = createTestApp()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, bunServer) => app.fetch(request, { server: bunServer }),
    })
    const get = async (path: string, host: string) => {
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        headers: { Host: host },
      })
      await response.body?.cancel()
      return response.status
    }
    try {
      for (const path of ['/chat/runs', '/system/health']) {
        expect(await get(path, `rebound.example:${server.port}`)).toBe(403)
        for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
          expect(await get(path, `${host}:${server.port}`)).toBe(200)
        }
      }
      // MCP clients in a container reach this computer by another name, and
      // the endpoint has its own refusal for browsers.
      expect(await get('/mcp', 'host.docker.internal')).not.toBe(403)
    } finally {
      server.stop(true)
    }
  })

  it('tells the tools which address serves its own files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-file-route-'))
    const previous = process.env.ROO_DIR
    process.env.ROO_DIR = dir
    try {
      createTestApp()
      const path = join(await getToolOutputDir(), 'made.pdf')
      writeFileSync(path, 'made')
      const query = `/files/raw?path=${encodeURIComponent(path)}`
      expect(await ownFile(`http://127.0.0.1:32123${query}`)).toEqual({
        path,
        size: 4,
      })
      expect(await ownFile(`http://127.0.0.1:32124${query}`)).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.ROO_DIR
      else process.env.ROO_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Chrome leaves Origin out of an extension page's GET, whichever extension
  // it is. Only Roo's can fetch the key, because a POST always names its origin.
  describe('a browser GET that does not say who sent it', () => {
    const base = 'http://127.0.0.1:32123'
    const fromPage = {
      Host: '127.0.0.1:32123',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
    }
    const get = (path: string, headers: Record<string, string>) =>
      createTestApp().request(`${base}${path}`, { headers }, localServer)
    const fetchKey = (origin?: string) =>
      createTestApp().request(
        `${base}/app-key`,
        { method: 'POST', headers: origin ? { Origin: origin } : {} },
        localServer,
      )
    const PRIVATE = [
      '/remote/settings',
      '/remote/devices',
      '/remote/pairing/qr.svg?code=1',
      '/chat/runs',
      '/files',
      '/files/raw?path=/x.pdf',
      '/providers',
      '/agents',
      '/conversations',
      '/memory/notes',
      '/browsing-memory/settings',
      '/ask-user/pending',
      '/secrets',
      '/browser-import/sources',
      '/klavis/api-key',
      '/mcp-manager/agents',
      '/system/diagnostics',
    ]

    it('is refused on private routes, however it is sent', async () => {
      for (const path of PRIVATE) {
        const response = await get(path, fromPage)
        expect(`${path} ${response.status}`).toBe(`${path} 403`)
        const wrong = await get(path, { ...fromPage, [APP_KEY_HEADER]: 'x' })
        expect(`${path} ${wrong.status}`).toBe(`${path} 403`)
      }
      const tab = {
        ...fromPage,
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      }
      expect((await get('/chat/runs', tab)).status).toBe(403)
    })

    it('is answered with the key, which only Roo’s extension gets', async () => {
      for (const origin of [
        undefined,
        'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'http://localhost:3000',
      ]) {
        expect((await fetchKey(origin)).status).toBe(403)
      }
      const granted = await fetchKey(NATIVE_EXTENSION_ORIGIN)
      const { key } = (await granted.json()) as { key: string }
      const response = await get('/chat/runs', {
        ...fromPage,
        [APP_KEY_HEADER]: key,
      })
      expect(response.status).toBe(200)
    })

    it('leaves health checks, local tools and embedded files working', async () => {
      expect((await get('/system/health', fromPage)).status).toBe(200)
      // A launcher or curl sends no Sec-Fetch headers.
      expect((await get('/chat/runs', { Host: fromPage.Host })).status).toBe(
        200,
      )
      for (const embed of [
        { 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' },
        { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' },
        { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
        // The player in a tab that shows a sound or a video.
        ...['audio', 'video'].map((dest) => ({
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-Mode': 'no-cors',
          'Sec-Fetch-Dest': dest,
        })),
      ]) {
        const file = await get('/files/raw?path=relative.png', {
          ...fromPage,
          ...embed,
        })
        // Past the check: the route itself refuses the path.
        expect(file.status).toBe(400)
      }
      // A fetch() in such a tab, or a player in another page, is not that.
      for (const other of [
        { 'Sec-Fetch-Site': 'same-origin' },
        { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'video' },
      ]) {
        const file = await get('/files/raw?path=relative.png', {
          ...fromPage,
          ...other,
        })
        expect(file.status).toBe(403)
      }
    })
  })
})
