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

function createApp(initiallyEnabled = false) {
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
        return Response.json({ ok: true })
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
      body: JSON.stringify({ conversationId: 'x' }),
    })
    expect(chat.status).toBe(200)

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
          body: JSON.stringify({ message: 'also check prices', id: steer }),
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
})
