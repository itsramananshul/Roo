/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Phone control over the LAN: the pairing page, QR rendering and the
 * bearer-gated proxy the phone uses.
 *
 * The proxy is an allowlist in front of the ordinary local API. Phone requests
 * never reach a route directly and never carry a browser Origin the server
 * trusts; the gateway re-issues each allowed call as a loopback request with
 * the extension origin, so every existing origin check keeps working. Nothing
 * outside the allowlist is reachable, whatever token the caller holds.
 */

import { zValidator } from '@hono/zod-validator'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  AcpAgentTypeSchema,
  ChatAccessModeSchema,
} from '@roo/shared/schemas/agent'
import { Hono, type MiddlewareHandler } from 'hono'
import { every } from 'hono/combine'
import QRCode from 'qrcode'
import { z } from 'zod'
import { RemoteService } from '../../lib/remote/remote-service'
import { requireAppKey } from '../middleware/require-app-key'
import { requireTrustedOrigin } from '../middleware/require-trusted-origin'
import { REMOTE_ICON_PNG_BASE64 } from '../remote/mobile-icon'
import { REMOTE_MOBILE_PAGE } from '../remote/mobile-page'
import { ScreenCapture } from '../remote/screen-capture'
import type { Env } from '../types'
import { NATIVE_EXTENSION_ORIGIN } from '../utils/cors'
import { requireTrustedAppOrigin } from '../utils/request-auth'

const PairSchema = z.object({
  code: z.string().trim().min(1).max(12),
  name: z.string().trim().max(80).optional(),
})

const SettingsPatchSchema = z.object({
  enabled: z.boolean(),
})

const DeviceIdParamSchema = z.object({ deviceId: z.string().uuid() })

const QrQuerySchema = z.object({ code: z.string().trim().min(1).max(12) })

/** Decoded once; the icon is static for the life of the process. */
const REMOTE_ICON_PNG = Uint8Array.from(
  Buffer.from(REMOTE_ICON_PNG_BASE64, 'base64'),
)

/**
 * Paths the phone may call. Methods are checked in the same rule: reading a
 * conversation is safe, starting or stopping one is the phone's whole point.
 */
const ALLOWED_API_CALLS: Array<{ method: string; pattern: RegExp }> = [
  { method: 'GET', pattern: /^\/conversations$/ },
  { method: 'GET', pattern: /^\/conversations\/[0-9a-f-]{36}$/ },
  { method: 'GET', pattern: /^\/agents$/ },
  // The models a coding agent offers, read when the phone's picker opens.
  { method: 'GET', pattern: /^\/agents\/[0-9a-f-]{36}\/models$/ },
  { method: 'GET', pattern: /^\/providers$/ },
  { method: 'GET', pattern: /^\/chat\/runs$/ },
  { method: 'GET', pattern: /^\/chat\/[0-9a-f-]{36}\/(state|stream)$/ },
  { method: 'POST', pattern: /^\/chat$/ },
  { method: 'POST', pattern: /^\/chat\/[0-9a-f-]{36}\/stop$/ },
  // The chat's access mode, so the phone shows and changes the one the agent
  // works in instead of a copy of its own.
  { method: 'GET', pattern: /^\/chat\/[0-9a-f-]{36}\/access-mode$/ },
  { method: 'PUT', pattern: /^\/chat\/[0-9a-f-]{36}\/access-mode$/ },
  // Steering a live run from the phone: add a message, list the queue, and
  // send a queued message now. Editing or withdrawing queued ones stays on
  // the computer.
  { method: 'POST', pattern: /^\/chat\/[0-9a-f-]{36}\/steer$/ },
  { method: 'GET', pattern: /^\/chat\/[0-9a-f-]{36}\/steers$/ },
  {
    method: 'POST',
    pattern: /^\/chat\/[0-9a-f-]{36}\/steers\/[0-9a-f-]{36}\/now$/,
  },
  // Questions an agent asked with ask_user, answerable from the phone.
  { method: 'GET', pattern: /^\/ask-user\/pending$/ },
  { method: 'POST', pattern: /^\/ask-user\/[0-9a-f-]{36}\/answer$/ },
]

/**
 * What a phone may put in a chat request: who runs it, the message, and the
 * per-turn choices the composer offers (access mode, memory, an agent's
 * model). Everything else the local API accepts (working directory, system
 * prompt, browser context with its MCP servers, attachments, goals) is the
 * computer's to set, so the gateway drops it before forwarding.
 */
const PhoneChatRequestSchema = z.object({
  conversationId: z.string().uuid(),
  message: z.string().max(32_000),
  target: z.union([
    z
      .object({
        type: z.literal('browseros'),
        providerId: z.string().min(1).max(128),
      })
      .strict(),
    z
      .object({
        type: AcpAgentTypeSchema,
        agentId: z.string().min(1).max(128),
      })
      .strict(),
  ]),
  accessMode: ChatAccessModeSchema.optional(),
  memoryEnabled: z.boolean().optional(),
  modelId: z.string().trim().min(1).max(200).optional(),
})

/** The same for a message to a live run: a phone has no tab to send it from. */
const PhoneSteerRequestSchema = z.object({
  message: z.string(),
  id: z.string().optional(),
  now: z.boolean().optional(),
})

async function phoneSteerBody(request: Request): Promise<string | null> {
  const parsed = PhoneSteerRequestSchema.safeParse(
    await request.json().catch(() => undefined),
  )
  return parsed.success ? JSON.stringify(parsed.data) : null
}

/** The phone's chat body reduced to the fields above, or null if invalid. */
async function phoneChatBody(request: Request): Promise<string | null> {
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return null
  }
  const parsed = PhoneChatRequestSchema.safeParse(raw)
  if (!parsed.success) return null
  const { modelId, ...body } = parsed.data
  // A model override only means something to a coding agent.
  return JSON.stringify(
    body.target.type === 'browseros' || !modelId ? body : { ...body, modelId },
  )
}

/**
 * What a phone is told about each agent and provider: enough to list and pick
 * one. The local replies also carry an agent's command and environment and a
 * provider's request headers, which often hold keys, and the phone's
 * connection is plain HTTP.
 */
const PHONE_LISTS: Record<string, { list: string; fields: string[] }> = {
  '/agents': { list: 'agents', fields: ['id', 'name', 'type', 'modelId'] },
  '/providers': {
    list: 'providers',
    fields: ['id', 'name', 'kind', 'modelId'],
  },
}

/** Reduces a list reply to the phone's fields; other replies pass unchanged. */
async function phoneReply(path: string, response: Response): Promise<Response> {
  const shape = PHONE_LISTS[path]
  if (!shape || !response.ok) return response
  const body = (await response.json()) as Record<
    string,
    Array<Record<string, unknown>> | undefined
  >
  const rows = (body[shape.list] ?? []).map((row) =>
    Object.fromEntries(shape.fields.map((field) => [field, row[field]])),
  )
  return Response.json(
    { [shape.list]: rows },
    { headers: { 'X-Content-Type-Options': 'nosniff' } },
  )
}

function isAllowedApiCall(method: string, path: string): boolean {
  return ALLOWED_API_CALLS.some(
    (call) => call.method === method && call.pattern.test(path),
  )
}

export interface RemoteRouteDeps {
  service?: RemoteService
  /** The loopback port the gateway forwards to. */
  serverPort: number
  /** Frame source for the phone's screen view; absent in route tests. */
  browserSession?: BrowserSession
  /** Injectable for tests so proxy assertions never open a socket. */
  forward?: (request: Request) => Promise<Response>
}

/** Set by the bearer check: aborts if the calling phone is revoked. */
type RemoteEnv = Env & { Variables: { revoked: AbortSignal } }

/**
 * Roo's own extension on this computer. These routes are mounted ahead of the
 * server's blanket checks, so they apply them themselves: on its own,
 * requireTrustedAppOrigin accepts any extension and any localhost page.
 */
const desktopOnly = every(
  requireTrustedOrigin(),
  requireAppKey(),
  requireTrustedAppOrigin(),
)

/**
 * A code is claimed by the page this server gave the phone, whatever address
 * the phone used. Other extensions and web pages on this computer name
 * themselves in Origin and are refused before they can spend the code.
 */
const ownPageOnly: MiddlewareHandler<Env> = async (c, next) => {
  const origin = c.req.header('origin')
  const host = c.req.header('host')
  if (
    origin !== undefined &&
    origin !== `http://${host}` &&
    origin !== `https://${host}`
  ) {
    return c.json({ error: 'Forbidden' }, 403)
  }
  return next()
}

export function createRemoteRoutes(deps: RemoteRouteDeps) {
  const service =
    deps.service ?? new RemoteService({ serverPort: deps.serverPort })
  const screenCapture = deps.browserSession
    ? new ScreenCapture(deps.browserSession)
    : null

  const forwardToLocalApi = async (
    request: Request,
    revoked: AbortSignal,
  ): Promise<Response> => {
    if (deps.forward) return deps.forward(request)
    const url = new URL(request.url)
    const targetPath = url.pathname.replace(/^\/remote\/api/, '') || '/'
    const target = `http://127.0.0.1:${deps.serverPort}${targetPath}${url.search}`
    const headers = new Headers()
    headers.set('origin', NATIVE_EXTENSION_ORIGIN)
    const accept = request.headers.get('accept')
    if (accept) headers.set('accept', accept)
    const contentType = request.headers.get('content-type')
    if (contentType) headers.set('content-type', contentType)
    const body =
      request.method === 'GET' || request.method === 'HEAD'
        ? undefined
        : await request.arrayBuffer()
    const response = await fetch(target, {
      method: request.method,
      headers,
      body: body?.byteLength ? body : undefined,
      signal: AbortSignal.any([request.signal, revoked]),
    })
    const responseHeaders = new Headers()
    for (const name of ['content-type', 'cache-control']) {
      const value = response.headers.get(name)
      if (value) responseHeaders.set(name, value)
    }
    responseHeaders.set('x-content-type-options', 'nosniff')
    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    })
  }

  /** A screen frame is a still image; never let a phone cache an older one. */
  const jpegResponse = (frame: Buffer): Response => {
    // Copy into a plain ArrayBuffer: Buffer may sit on a shared backbuffer,
    // which Blob/Response reject at the type level.
    const bytes = new Uint8Array(frame.byteLength)
    bytes.set(frame)
    return new Response(bytes.buffer, {
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }

  return (
    new Hono<RemoteEnv>()
      .get('/', (c) => {
        c.header('Cache-Control', 'no-store')
        return c.html(REMOTE_MOBILE_PAGE)
      })
      .get('/manifest.webmanifest', (c) =>
        c.json(
          {
            name: 'Roo Remote',
            short_name: 'Roo',
            start_url: '/remote',
            display: 'standalone',
            background_color: '#ffffff',
            theme_color: '#ffffff',
            icons: [
              { src: '/remote/icon.png', sizes: '128x128', type: 'image/png' },
            ],
          },
          200,
          { 'Content-Type': 'application/manifest+json' },
        ),
      )
      // Public like the page itself: it is only Roo's logo.
      .get(
        '/icon.png',
        () =>
          new Response(REMOTE_ICON_PNG, {
            headers: {
              'Content-Type': 'image/png',
              'Cache-Control': 'public, max-age=86400',
              'X-Content-Type-Options': 'nosniff',
            },
          }),
      )
      // Public on purpose: the page needs to know whether to offer pairing at
      // all. It exposes one bit and no device information.
      .get('/status', async (c) => {
        const { enabled } = await service.getStatus()
        return c.json({ enabled })
      })
      .post('/pair', ownPageOnly, zValidator('json', PairSchema), async (c) => {
        const { code, name } = c.req.valid('json')
        const settings = await service.getStatus()
        if (!settings.enabled) return c.json({ enabled: false }, 403)
        const paired = await service.claimPairing(code, name ?? 'Phone')
        if (!paired) {
          return c.json({ error: 'Invalid or expired pairing code' }, 401)
        }
        return c.json({ token: paired.token, device: paired.device })
      })
      // A paired phone can forget itself: revoke the token it is using.
      .post('/unpair', async (c) => {
        const device = await service.authenticate(c.req.header('authorization'))
        if (!device) {
          return c.json({ error: 'Pair this device first' }, 401)
        }
        await service.revoke(device.id)
        return c.json({ success: true })
      })
      // Everything under /api is the phone's authenticated proxy. Authorization
      // runs here rather than in a route handler so an unknown path cannot be
      // detected without a valid token.
      .use('/api/*', async (c, next) => {
        const device = await service.authenticate(c.req.header('authorization'))
        if (!device) {
          return c.json({ error: 'Pair this device first' }, 401)
        }
        c.set('revoked', service.revocationSignal(device.id))
        return next()
      })
      .all('/api/*', async (c) => {
        const path = c.req.path.replace(/^\/remote\/api/, '') || '/'
        if (!isAllowedApiCall(c.req.method, path)) {
          return c.json({ error: 'Not found' }, 404)
        }
        let request = c.req.raw
        const readBody =
          path === '/chat'
            ? phoneChatBody
            : path.endsWith('/steer')
              ? phoneSteerBody
              : undefined
        if (c.req.method === 'POST' && readBody) {
          const body = await readBody(request.clone())
          if (!body) return c.json({ error: 'Invalid chat request' }, 400)
          request = new Request(request.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            signal: request.signal,
          })
        }
        try {
          return await phoneReply(
            path,
            await forwardToLocalApi(request, c.get('revoked')),
          )
        } catch {
          return c.json({ error: 'Local assistant unavailable' }, 502)
        }
      })
      // Screen frames share the phone's bearer gate but are generated here, so
      // they bypass the loopback API allowlist by design.
      .use('/screen/*', async (c, next) => {
        const device = await service.authenticate(c.req.header('authorization'))
        if (!device) {
          return c.json({ error: 'Pair this device first' }, 401)
        }
        return next()
      })
      .get('/screen/tab', async (c) => {
        if (!screenCapture) {
          return c.json({ error: 'Screen capture unavailable' }, 503)
        }
        try {
          const frame = await screenCapture.captureActiveTab()
          if (!frame) {
            return c.json(
              { error: 'Switch to a web page to view the tab' },
              404,
            )
          }
          return jpegResponse(frame)
        } catch {
          return c.json({ error: 'Could not capture the tab' }, 503)
        }
      })
      .get('/screen/desktop', async (c) => {
        if (!screenCapture) {
          return c.json({ error: 'Screen capture unavailable' }, 503)
        }
        try {
          const frame = await screenCapture.captureDesktop()
          if (!frame) {
            return c.json({ error: 'Desktop capture is unavailable' }, 503)
          }
          return jpegResponse(frame)
        } catch {
          return c.json({ error: 'Could not capture the desktop' }, 503)
        }
      })
      // The extension-only half. desktopOnly requires a loopback host, so a
      // phone on the LAN cannot reach these even with a token; only the
      // paired proxy above serves it.
      .get('/settings', desktopOnly, async (c) =>
        c.json(await service.getStatus()),
      )
      .put(
        '/settings',
        desktopOnly,
        zValidator('json', SettingsPatchSchema),
        async (c) => {
          await service.setEnabled(c.req.valid('json').enabled)
          return c.json(await service.getStatus())
        },
      )
      .post('/pairing', desktopOnly, async (c) => {
        try {
          return c.json(await service.createPairingCode())
        } catch {
          return c.json({ error: 'Enable remote access first' }, 409)
        }
      })
      .get(
        '/pairing/qr.svg',
        desktopOnly,
        zValidator('query', QrQuerySchema),
        async (c) => {
          const { code } = c.req.valid('query')
          const status = await service.getStatus()
          if (!status.enabled || status.pairing?.code !== code) {
            return c.json({ error: 'No active pairing code' }, 409)
          }
          const url = `${status.lanUrls[0] ?? `http://127.0.0.1:${deps.serverPort}/remote`}?code=${encodeURIComponent(code)}`
          const svg = await QRCode.toString(url, {
            type: 'svg',
            margin: 1,
            width: 240,
          })
          return c.body(svg, 200, {
            'Content-Type': 'image/svg+xml',
            'Cache-Control': 'no-store',
          })
        },
      )
      .get('/devices', desktopOnly, async (c) => {
        const status = await service.getStatus()
        return c.json({ devices: status.devices })
      })
      .delete(
        '/devices/:deviceId',
        desktopOnly,
        zValidator('param', DeviceIdParamSchema),
        async (c) => {
          const revoked = await service.revoke(c.req.valid('param').deviceId)
          if (!revoked) return c.json({ error: 'Unknown device' }, 404)
          return c.json({ success: true })
        },
      )
  )
}
