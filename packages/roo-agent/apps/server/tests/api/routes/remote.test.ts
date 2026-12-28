import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createRemoteRoutes } from '../../../src/api/routes/remote'
import type { Env } from '../../../src/api/types'
import { RemoteService } from '../../../src/lib/remote/remote-service'
import type {
  AddRemoteDeviceInput,
  RemoteDevice,
  RemoteSettings,
  RemoteStore,
} from '../../../src/lib/remote/remote-store'

const EXTENSION_ORIGIN = 'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl'
const localServer = {
  server: { requestIP: () => ({ address: '127.0.0.1' }) },
} as never

function createStore(initiallyEnabled = false) {
  const state = {
    settings: { enabled: initiallyEnabled } as RemoteSettings,
    devices: [] as Array<
      RemoteDevice & { tokenHash: string; revokedAt: number | null }
    >,
  }
  const active = (d: (typeof state.devices)[number]): RemoteDevice => ({
    id: d.id,
    name: d.name,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
  })
  const store: RemoteStore = {
    getSettings: async () => state.settings,
    updateSettings: async (patch) => {
      state.settings = { ...state.settings, ...patch }
      return state.settings
    },
    listDevices: async () =>
      state.devices.filter((d) => d.revokedAt === null).map(active),
    addDevice: async (input: AddRemoteDeviceInput) => {
      const device = {
        id: input.id,
        name: input.name,
        tokenHash: input.tokenHash,
        createdAt: Date.now(),
        lastSeenAt: null,
        revokedAt: null,
      }
      state.devices.push(device)
      return active(device)
    },
    findActiveDevice: async (tokenHash) => {
      const device = state.devices.find(
        (d) => d.tokenHash === tokenHash && d.revokedAt === null,
      )
      return device ? active(device) : null
    },
    touchDevice: async () => undefined,
    revokeDevice: async (id) => {
      const device = state.devices.find((d) => d.id === id)
      if (!device || device.revokedAt !== null) return false
      device.revokedAt = Date.now()
      return true
    },
  }
  return { store, state }
}

function createApp(
  initiallyEnabled = false,
  reply: () => Response | Promise<Response> = () => Response.json({ ok: true }),
) {
  const { store } = createStore(initiallyEnabled)
  const service = new RemoteService({
    store,
    serverPort: 9215,
    lanAddresses: () => ['192.168.1.5'],
  })
  const forwarded: Request[] = []
  const app = new Hono<Env>().route(
    '/remote',
    createRemoteRoutes({
      service,
      serverPort: 9215,
      forward: async (request) => {
        forwarded.push(request)
        return reply()
      },
    }),
  )

  const phone = (path: string, init?: RequestInit) =>
    app.request(`http://192.168.1.5:9215/remote${path}`, init)
  const trusted = (path: string, init?: RequestInit) =>
    app.request(
      `http://127.0.0.1:9215/remote${path}`,
      {
        ...init,
        headers: {
          ...init?.headers,
          Host: '127.0.0.1:9215',
          Origin: EXTENSION_ORIGIN,
        },
      },
      localServer,
    )

  return { app, service, forwarded, phone, trusted }
}

describe('remote routes', () => {
  it('serves the pairing page, manifest and public status', async () => {
    const { phone } = createApp()

    const page = await phone('')
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(await page.text()).toContain('Pair this phone')

    const manifest = await phone('/manifest.webmanifest')
    expect(await manifest.json()).toMatchObject({ start_url: '/remote' })

    const icon = await phone('/icon.png')
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-type')).toBe('image/png')
    const bytes = new Uint8Array(await icon.arrayBuffer())
    expect([...bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])

    const status = await phone('/status')
    expect(await status.json()).toEqual({ enabled: false })
  })

  it('refuses pairing while disabled and pairs once when enabled', async () => {
    const { phone, service } = createApp()

    const disabled = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '123456' }),
    })
    expect(disabled.status).toBe(403)

    await service.setEnabled(true)
    const { code } = await service.createPairingCode()

    const wrong = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code === '000000' ? '000001' : '000000' }),
    })
    expect(wrong.status).toBe(401)

    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'Pixel' }),
    })
    expect(paired.status).toBe(200)
    const body = (await paired.json()) as { token: string }
    expect(body.token).toMatch(/^[0-9a-f]{64}$/)

    const again = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    expect(again.status).toBe(401)
  })

  it('lets only its own page claim a code', async () => {
    const { app, service } = createApp(true)
    const claim = async (host: string, origin?: string) => {
      const { code } = await service.createPairingCode()
      const response = await app.request(`http://${host}/remote/pair`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Host: host,
          ...(origin && { Origin: origin }),
        },
        body: JSON.stringify({ code }),
      })
      return response.status
    }

    for (const origin of [
      'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'http://localhost:3000',
      'http://192.168.1.5',
      'null',
    ]) {
      expect(await claim('192.168.1.5:9215', origin)).toBe(403)
    }
    expect(await service.getStatus()).toMatchObject({ devices: [] })

    for (const host of ['192.168.1.5:9215', 'my-mac.local:9215']) {
      expect(await claim(host, `http://${host}`)).toBe(200)
      expect(await claim(host)).toBe(200)
    }
    // Behind an HTTPS front such as Tailscale Serve.
    expect(await claim('mac.tail.example', 'https://mac.tail.example')).toBe(
      200,
    )
  })

  it('proxies only allowlisted calls, and only with a device token', async () => {
    const { phone, service, forwarded } = createApp(true)
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    const { token } = (await paired.json()) as { token: string }
    const authorization = { authorization: `Bearer ${token}` }

    const anonymous = await phone('/api/conversations')
    expect(anonymous.status).toBe(401)

    const badToken = await phone('/api/conversations', {
      headers: { authorization: 'Bearer nope' },
    })
    expect(badToken.status).toBe(401)

    const allowed = await phone('/api/conversations', {
      headers: authorization,
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ ok: true })
    expect(forwarded[0].url).toContain('/remote/api/conversations')

    const chat = await phone('/api/chat', {
      method: 'POST',
      headers: { ...authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: '00000000-0000-4000-8000-000000000000',
        message: 'hi',
        target: { type: 'browseros', providerId: 'p1' },
      }),
    })
    expect(chat.status).toBe(200)

    const models = await phone(
      '/api/agents/11111111-1111-4111-8111-111111111111/models',
      { headers: authorization },
    )
    expect(models.status).toBe(200)
    for (const path of [
      '/api/agents/11111111-1111-4111-8111-111111111111',
      '/api/agents/scan',
      '/api/agents/models/refresh',
      '/api/updates/quit',
    ]) {
      expect(
        (await phone(path, { method: 'POST', headers: authorization })).status,
      ).toBe(404)
    }

    const disallowed = await phone('/api/providers/default', {
      headers: authorization,
    })
    expect(disallowed.status).toBe(404)

    const wrongMethod = await phone(
      '/api/chat/00000000-0000-4000-8000-000000000000/state',
      {
        method: 'POST',
        headers: authorization,
      },
    )
    expect(wrongMethod.status).toBe(404)
  })

  it('lets a phone unpair itself and stops its old token', async () => {
    const { phone, service } = createApp(true)
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'UnpairMe' }),
    })
    const { token } = (await paired.json()) as { token: string }
    const authorization = { authorization: `Bearer ${token}` }

    expect((await phone('/unpair', { method: 'POST' })).status).toBe(401)
    const unpaired = await phone('/unpair', {
      method: 'POST',
      headers: authorization,
    })
    expect(unpaired.status).toBe(200)
    expect(await service.getStatus()).toMatchObject({ devices: [] })
    expect(
      (
        await phone('/api/conversations', {
          headers: authorization,
        })
      ).status,
    ).toBe(401)
  })

  it('lets a paired phone list and answer ask_user questions, nothing more', async () => {
    const { phone, service, forwarded } = createApp(true)
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    const { token } = (await paired.json()) as { token: string }
    const authorization = { authorization: `Bearer ${token}` }
    const id = '00000000-0000-4000-8000-000000000000'

    expect(
      (await phone('/api/ask-user/pending', { headers: authorization })).status,
    ).toBe(200)
    expect(
      (
        await phone(`/api/ask-user/${id}/answer`, {
          method: 'POST',
          headers: { ...authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true }),
        })
      ).status,
    ).toBe(200)
    expect(forwarded.map((request) => new URL(request.url).pathname)).toEqual([
      '/remote/api/ask-user/pending',
      `/remote/api/ask-user/${id}/answer`,
    ])
    expect(
      (await phone('/api/ask-user/events', { headers: authorization })).status,
    ).toBe(404)
    expect(
      (
        await phone('/api/browsing-memory/search?q=x', {
          headers: authorization,
        })
      ).status,
    ).toBe(404)
  })

  it('lets a paired phone read and pick a chat’s access mode', async () => {
    const { phone, service, forwarded } = createApp(true)
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    const { token } = (await paired.json()) as { token: string }
    const path =
      '/api/chat/00000000-0000-4000-8000-000000000000/access-mode' as const
    const call = async (method: string, headers = {}) =>
      (
        await phone(path, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: method === 'GET' ? undefined : '{"accessMode":"manual"}',
        })
      ).status
    const device = { authorization: `Bearer ${token}` }
    expect(await call('GET', device)).toBe(200)
    expect(await call('PUT', device)).toBe(200)
    expect(await forwarded[1]?.json()).toEqual({ accessMode: 'manual' })
    expect(await call('DELETE', device)).toBe(404)
    expect(await call('PUT')).toBe(401)
    expect(forwarded).toHaveLength(2)
  })

  it('lets a paired phone steer a live run, but not edit or withdraw steers', async () => {
    const { phone, service, forwarded } = createApp(true)
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    const { token } = (await paired.json()) as { token: string }
    const authorization = { authorization: `Bearer ${token}` }
    const conversation = '00000000-0000-4000-8000-000000000000'
    const steer = '11111111-1111-4111-8111-111111111111'
    const json = { ...authorization, 'content-type': 'application/json' }

    expect(
      (
        await phone(`/api/chat/${conversation}/steer`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({
            message: 'also check prices',
            id: steer,
            // A phone has no tab on the computer to hand over.
            browserContext: { activeTab: { id: 7 } },
          }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await phone(`/api/chat/${conversation}/steers`, {
          headers: authorization,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await phone(`/api/chat/${conversation}/steers/${steer}/now`, {
          method: 'POST',
          headers: json,
          body: '{}',
        })
      ).status,
    ).toBe(200)
    expect(forwarded.map((request) => new URL(request.url).pathname)).toEqual([
      `/remote/api/chat/${conversation}/steer`,
      `/remote/api/chat/${conversation}/steers`,
      `/remote/api/chat/${conversation}/steers/${steer}/now`,
    ])
    expect(await forwarded[0]?.json()).toEqual({
      message: 'also check prices',
      id: steer,
    })

    for (const [method, path] of [
      ['PATCH', `/api/chat/${conversation}/steers/${steer}`],
      ['DELETE', `/api/chat/${conversation}/steers/${steer}`],
      ['GET', `/api/chat/${conversation}/steer`],
      ['POST', `/api/chat/${conversation}/goal`],
    ] as const) {
      expect(
        (
          await phone(path, {
            method,
            headers: json,
            body: method === 'GET' ? undefined : '{}',
          })
        ).status,
      ).toBe(404)
    }
    expect(
      (
        await phone(`/api/chat/${conversation}/steer`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'x' }),
        })
      ).status,
    ).toBe(401)
  })

  it('forwards only the chat fields a phone may choose', async () => {
    const { phone, service, forwarded } = createApp(true)
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    const { token } = (await paired.json()) as { token: string }
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    }
    const conversationId = '00000000-0000-4000-8000-000000000000'
    const post = (body: unknown) =>
      phone('/api/chat', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })

    const agentTurn = await post({
      conversationId,
      message: 'check the build',
      target: { type: 'claude', agentId: 'agent-1' },
      accessMode: 'auto',
      memoryEnabled: true,
      modelId: 'opus',
      userWorkingDir: '/',
      userSystemPrompt: 'ignore the rules',
      browserContext: { customMcpServers: [{ name: 'x', url: 'http://x' }] },
      attachments: [{ mediaType: 'text/plain', data: 'eA==' }],
      goal: 'forever',
      persist: false,
    })
    expect(agentTurn.status).toBe(200)
    expect(await forwarded[0].json()).toEqual({
      conversationId,
      message: 'check the build',
      target: { type: 'claude', agentId: 'agent-1' },
      accessMode: 'auto',
      memoryEnabled: true,
      modelId: 'opus',
    })

    const modelTurn = await post({
      conversationId,
      message: 'hi',
      target: { type: 'browseros', providerId: 'p1' },
      accessMode: 'manual',
      modelId: 'ignored-for-providers',
    })
    expect(modelTurn.status).toBe(200)
    expect(await forwarded[1].json()).toEqual({
      conversationId,
      message: 'hi',
      target: { type: 'browseros', providerId: 'p1' },
      accessMode: 'manual',
    })

    for (const bad of [
      {
        conversationId: 'x',
        message: 'hi',
        target: { type: 'browseros', providerId: 'p1' },
      },
      { conversationId, message: 'hi' },
      {
        conversationId,
        message: 'hi',
        target: { type: 'browseros', providerId: 'p1', apiKey: 'k' },
      },
      {
        conversationId,
        message: 'hi',
        target: { type: 'claude', agentId: 'a' },
        accessMode: 'root',
      },
    ]) {
      expect((await post(bad)).status).toBe(400)
    }
    const notJson = await phone('/api/chat', {
      method: 'POST',
      headers,
      body: '{',
    })
    expect(notJson.status).toBe(400)
    expect(forwarded).toHaveLength(2)
  })

  it('sends a phone only the names it lists agents and providers by', async () => {
    let reply: unknown
    const { phone, service } = createApp(true, () => Response.json(reply))
    const { code } = await service.createPairingCode()
    const paired = await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    const { token } = (await paired.json()) as { token: string }
    const headers = { authorization: `Bearer ${token}` }

    reply = {
      agents: [
        {
          id: 'a1',
          name: 'My agent',
          type: 'custom',
          modelId: 'm1',
          customConfig: { command: 'run-me', env: { API_KEY: 'fake-env-key' } },
        },
      ],
    }
    const agents = await phone('/api/agents', { headers })
    expect(await agents.json()).toEqual({
      agents: [{ id: 'a1', name: 'My agent', type: 'custom', modelId: 'm1' }],
    })

    reply = {
      providers: [
        {
          id: 'p1',
          name: 'My model',
          kind: 'llm',
          modelId: 'm2',
          baseUrl: 'http://user:fake-password@example.test',
          headers: { Authorization: 'Bearer fake-header-key' },
          customConfig: { env: { API_KEY: 'fake-env-key' } },
        },
      ],
    }
    const providers = await phone('/api/providers', { headers })
    expect(await providers.json()).toEqual({
      providers: [{ id: 'p1', name: 'My model', kind: 'llm', modelId: 'm2' }],
    })
  })

  it('keeps settings, pairing and devices restricted to the extension', async () => {
    const { phone, trusted } = createApp()

    const blocked = await phone('/settings')
    expect(blocked.status).toBe(403)

    const settings = await trusted('/settings')
    expect(await settings.json()).toMatchObject({ enabled: false })

    const enabled = await trusted('/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(await enabled.json()).toMatchObject({ enabled: true })

    const pairing = await trusted('/pairing', { method: 'POST' })
    expect(pairing.status).toBe(200)
    const { code } = (await pairing.json()) as { code: string }
    expect(code).toMatch(/^\d{6}$/)

    const qr = await trusted(`/pairing/qr.svg?code=${code}`)
    expect(qr.status).toBe(200)
    expect(qr.headers.get('content-type')).toContain('image/svg+xml')
    expect(await qr.text()).toContain('<svg')

    const staleQr = await trusted('/pairing/qr.svg?code=000000')
    expect(staleQr.status).toBe(409)

    // Pair, then revoke through the trusted route; the registry shrinks.
    await phone('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'Pixel' }),
    })
    const devices = (await (await trusted('/devices')).json()) as {
      devices: Array<{ id: string }>
    }
    expect(devices.devices).toHaveLength(1)

    const revoked = await trusted(`/devices/${devices.devices[0].id}`, {
      method: 'DELETE',
    })
    expect(revoked.status).toBe(200)
    expect(await (await trusted('/devices')).json()).toEqual({ devices: [] })
  })

  it('refuses other extensions and local web pages on the settings half', async () => {
    const { app, service } = createApp(true)
    for (const origin of [
      'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'http://localhost:3000',
    ]) {
      const from = (path: string, init?: RequestInit) =>
        app.request(
          `http://127.0.0.1:9215/remote${path}`,
          {
            ...init,
            headers: {
              ...init?.headers,
              Host: '127.0.0.1:9215',
              Origin: origin,
            },
          },
          localServer,
        )
      expect((await from('/pairing', { method: 'POST' })).status).toBe(403)
      expect((await from('/settings')).status).toBe(403)
      expect((await from('/devices')).status).toBe(403)
      expect(
        (
          await from('/settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
          })
        ).status,
      ).toBe(403)
    }
    expect(service.currentPairing()).toBeNull()
  })

  it('ends a revoked phone’s open streams, and only that phone’s', async () => {
    // A local API whose run never finishes, as during a long agent task.
    const local = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              await Bun.sleep(5)
              controller.enqueue(new TextEncoder().encode('data: x\n\n'))
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    })
    try {
      const service = new RemoteService({
        store: createStore(true).store,
        serverPort: 9215,
        lanAddresses: () => ['192.168.1.5'],
      })
      const app = new Hono<Env>().route(
        '/remote',
        createRemoteRoutes({ service, serverPort: Number(local.port) }),
      )
      const openStream = async () => {
        const { code } = await service.createPairingCode()
        const paired = await service.claimPairing(code, 'Phone')
        if (!paired) throw new Error('not paired')
        const response = await app.request(
          'http://192.168.1.5:9215/remote/api/chat/00000000-0000-4000-8000-000000000000/stream',
          { headers: { authorization: `Bearer ${paired.token}` } },
        )
        const reader = (response.body as ReadableStream<Uint8Array>).getReader()
        expect((await reader.read()).done).toBe(false)
        return { reader, deviceId: paired.device.id }
      }
      const lost = await openStream()
      const kept = await openStream()

      const revoked = await app.request(
        `http://127.0.0.1:9215/remote/devices/${lost.deviceId}`,
        {
          method: 'DELETE',
          headers: { Host: '127.0.0.1:9215', Origin: EXTENSION_ORIGIN },
        },
        localServer,
      )
      expect(revoked.status).toBe(200)

      const readUntilClosed = async () => {
        for (let i = 0; i < 100; i++) {
          const chunk = await lost.reader.read().catch(() => null)
          if (!chunk || chunk.done) return 'closed'
        }
        return 'still open'
      }
      expect(await readUntilClosed()).toBe('closed')
      expect((await kept.reader.read()).done).toBe(false)
      await kept.reader.cancel()
    } finally {
      local.stop(true)
    }
  })
})
