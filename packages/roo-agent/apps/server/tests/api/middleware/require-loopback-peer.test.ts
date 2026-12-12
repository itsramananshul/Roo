/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { requireLoopbackPeer } from '../../../src/api/middleware/require-loopback-peer'
import type { Env } from '../../../src/api/types'

function buildApp() {
  const app = new Hono<Env>()
  app.get('/remote', (c) => c.text('phone'))
  app.use('/*', requireLoopbackPeer())
  app.post('/mcp', (c) => c.json({ ok: true }))
  return app
}

// A stand-in for Bun's server that reports the peer address, so the test
// needs no LAN listener (which would itself trip a firewall prompt).
function from(address: string) {
  return { server: { requestIP: () => ({ address, family: 'IPv4', port: 1 }) } }
}

function post(app: Hono<Env>, path: string, env: unknown) {
  return app.fetch(
    new Request(`http://host${path}`, { method: 'POST' }),
    env as Env['Bindings'],
  )
}

describe('requireLoopbackPeer', () => {
  it('lets this computer reach guarded routes', async () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const res = await post(buildApp(), '/mcp', from(address))
      expect(res.status).toBe(200)
    }
  })

  it('rejects other devices on guarded routes', async () => {
    const res = await post(buildApp(), '/mcp', from('192.168.1.20'))
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error?: { code?: string } }
    expect(body.error?.code).toBe('FORBIDDEN_REMOTE_PEER')
  })

  it('keeps the phone page reachable from other devices', async () => {
    const res = await buildApp().fetch(
      new Request('http://host/remote'),
      from('192.168.1.20') as unknown as Env['Bindings'],
    )
    expect(res.status).toBe(200)
  })

  it('passes in-process requests that have no socket', async () => {
    const res = await buildApp().request('/mcp', { method: 'POST' })
    expect(res.status).toBe(200)
  })
})
