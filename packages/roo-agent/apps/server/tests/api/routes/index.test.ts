/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { KlavisService } from '../../../src/api/services/klavis'
import type { Env } from '../../../src/api/types'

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
})
