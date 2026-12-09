/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, describe, it } from 'bun:test'
import assert from 'node:assert'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKlavisRoutes } from '../../../src/api/routes/klavis'
import {
  KlavisApiKeyStore,
  KlavisService,
} from '../../../src/api/services/klavis'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// The Strata session never opens in these route tests; each test stubs fetch
// for the one Klavis call it checks.
const neverConnect = () => new Promise<never>(() => {})

function createRoute(rooId = 'user-123', apiKey: string | null = 'key') {
  return createKlavisRoutes({
    klavis: new KlavisService({ rooId, apiKey, connect: neverConnect }),
  })
}

describe('createKlavisRoutes', () => {
  it('normalizes string integrations into unauthenticated entries', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        integrations: ['Google Docs', 'Slack'],
      })) as typeof fetch

    const route = createRoute()
    const response = await route.request('/user-integrations?refresh=1')
    const body = await response.json()

    assert.strictEqual(response.status, 200)
    assert.deepStrictEqual(body, {
      integrations: [
        { name: 'Google Docs', is_authenticated: false },
        { name: 'Slack', is_authenticated: false },
      ],
      count: 2,
    })
  })

  it('supports object integrations with mixed auth flag formats', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        integrations: [
          { name: 'Google Docs', isAuthenticated: false },
          { name: 'Slack', is_authenticated: true },
        ],
      })) as typeof fetch

    const route = createRoute()
    const response = await route.request('/user-integrations?refresh=1')
    const body = await response.json()

    assert.strictEqual(response.status, 200)
    assert.deepStrictEqual(body, {
      integrations: [
        { name: 'Google Docs', is_authenticated: false },
        { name: 'Slack', is_authenticated: true },
      ],
      count: 2,
    })
  })

  it('resolves auth URLs with normalized server name keys', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        strataServerUrl: 'https://strata.example.com',
        strataId: 'strata-123',
        addedServers: ['Google Docs'],
        oauthUrls: { google_docs: 'https://oauth.example.com/google-docs' },
        apiKeyUrls: {
          google_docs: 'https://auth.example.com/setup?instance_id=abc123',
        },
      })) as typeof fetch

    const route = createRoute()
    const response = await route.request('/servers/add', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ serverName: 'Google Docs' }),
    })
    const body = await response.json()

    assert.strictEqual(response.status, 200)
    assert.deepStrictEqual(body, {
      success: true,
      serverName: 'Google Docs',
      strataId: 'strata-123',
      addedServers: ['Google Docs'],
      oauthUrl: 'https://oauth.example.com/google-docs',
      apiKeyUrl: 'https://auth.example.com/setup?instance_id=abc123',
    })
  })

  it('rejects unsupported API-key connector names with 400', async () => {
    let called = false
    globalThis.fetch = (async () => {
      called = true
      return Response.json({})
    }) as typeof fetch

    const route = createRoute()
    const response = await route.request('/servers/submit-api-key', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serverName: 'Unknown App',
        apiKey: 'secret',
        apiKeyUrl: 'https://auth.example.com/setup?instance_id=abc123',
      }),
    })
    const body = await response.json()

    assert.strictEqual(response.status, 400)
    assert.deepStrictEqual(body, { error: 'Invalid server: Unknown App' })
    assert.strictEqual(called, false)
  })

  it('calls the Klavis API directly with the user key', async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(input),
        auth: new Headers(init?.headers).get('Authorization'),
      })
      return Response.json({ integrations: [] })
    }) as typeof fetch

    const route = createRoute('user-123', 'klavis-secret')
    const response = await route.request('/user-integrations?refresh=1')

    assert.strictEqual(response.status, 200)
    assert.deepStrictEqual(calls, [
      {
        url: 'https://api.klavis.ai/user/user-123/integrations',
        auth: 'Bearer klavis-secret',
      },
    ])
  })

  it('uses the built-in relay without a key and sends no credentials', async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const headers = new Headers(init?.headers)
      calls.push({ url: String(input), auth: headers.get('Authorization') })
      return Response.json({ integrations: [] })
    }) as typeof fetch

    const route = createRoute('user-123', null)
    const response = await route.request('/user-integrations?refresh=1')

    assert.strictEqual(response.status, 200)
    assert.deepStrictEqual(calls, [
      {
        url: 'https://llm.browseros.com/klavis/user/user-123/integrations',
        auth: null,
      },
    ])
  })

  it('contacts nothing at launch or in the app list without connected apps', async () => {
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return Response.json({ integrations: ['Slack'] })
    }) as typeof fetch
    let connects = 0
    const klavis = new KlavisService({
      rooId: 'user-123',
      connect: async () => {
        connects++
        return await neverConnect()
      },
    })
    await klavis.reloadApiKey()
    const route = createKlavisRoutes({ klavis })

    const servers = await (await route.request('/servers')).json()
    assert.ok(servers.count > 0)
    const status = await (await route.request('/api-key')).json()
    assert.strictEqual(status.connection, 'built-in')
    const integrations = await (
      await route.request('/user-integrations')
    ).json()
    assert.deepStrictEqual(integrations, { integrations: [], count: 0 })

    assert.deepStrictEqual(calls, [])
    assert.strictEqual(connects, 0)
    assert.strictEqual(klavis.isActive(), false)
    await klavis.stop()
  })

  it('saves, reports and clears the key without ever returning it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-klavis-key-test-'))
    globalThis.fetch = (async () => {
      throw new Error('offline')
    }) as typeof fetch
    const klavis = new KlavisService({
      rooId: 'user-123',
      apiKeyStore: new KlavisApiKeyStore({ dataDir: () => dir, env: {} }),
      retryDelaysMs: [],
    })
    const route = createKlavisRoutes({ klavis })

    try {
      let body = await (await route.request('/api-key')).json()
      assert.strictEqual(body.configured, false)
      assert.strictEqual(body.connection, 'built-in')

      const rejected = await route.request('/api-key', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: 'has space' }),
      })
      assert.strictEqual(rejected.status, 400)

      const saved = await route.request('/api-key', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: '  sk-klavis-1  ' }),
      })
      const savedText = await saved.text()
      assert.strictEqual(saved.status, 200)
      assert.ok(!savedText.includes('sk-klavis-1'))
      assert.strictEqual(JSON.parse(savedText).source, 'settings')
      assert.strictEqual(JSON.parse(savedText).connection, 'own-key')
      assert.strictEqual(
        readFileSync(join(dir, 'klavis-api-key'), 'utf8'),
        'sk-klavis-1\n',
      )
      assert.strictEqual(
        statSync(join(dir, 'klavis-api-key')).mode & 0o777,
        0o600,
      )
      assert.strictEqual(klavis.isConfigured(), true)

      body = await (
        await route.request('/api-key', { method: 'DELETE' })
      ).json()
      assert.strictEqual(body.configured, false)
      assert.strictEqual(body.connection, 'built-in')
      assert.strictEqual(existsSync(join(dir, 'klavis-api-key')), false)
      assert.strictEqual(klavis.isConfigured(), true)
    } finally {
      await klavis.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
