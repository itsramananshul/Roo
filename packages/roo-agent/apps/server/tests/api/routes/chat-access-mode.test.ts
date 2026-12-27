import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatRoutes } from '../../../src/api/routes/chat'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { closeDb, initializeDb } from '../../../src/lib/db'

const localServer = {
  server: { requestIP: () => ({ address: '127.0.0.1' }) },
} as never
const appHeaders = {
  Host: 'localhost',
  Origin: 'chrome-extension://assistant',
  'Content-Type': 'application/json',
}

describe('/chat access mode routes', () => {
  let dir: string
  afterEach(() => {
    closeDb()
    rmSync(dir, { recursive: true, force: true })
  })

  async function setup() {
    dir = mkdtempSync(join(tmpdir(), 'roo-access-mode-route-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    const conversationId = crypto.randomUUID()
    await new DbConversationStore().save({
      id: conversationId,
      messages: [{ id: 'u1', role: 'user', parts: [] }],
      targetType: 'browseros',
    })
    const app = createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
    })
    const call = (
      method: 'GET' | 'PUT',
      body?: unknown,
      id = conversationId,
      headers: Record<string, string> = appHeaders,
    ) =>
      app.request(
        `http://localhost/${id}/access-mode`,
        { method, headers, body: body && JSON.stringify(body) },
        localServer,
      )
    return { call }
  }

  it('reads none for an older chat, then the mode that was picked', async () => {
    const { call } = await setup()
    expect(await (await call('GET')).json()).toEqual({ accessMode: null })
    const put = await call('PUT', { accessMode: 'manual' })
    expect(put.status).toBe(200)
    expect(await (await call('GET')).json()).toEqual({ accessMode: 'manual' })
  })

  it('refuses unknown chats, unknown modes and web pages', async () => {
    const { call } = await setup()
    const other = crypto.randomUUID()
    // A new chat asks before it is saved. That is no error, and the browser
    // would show one in the console for a 404.
    const unknown = await call('GET', undefined, other)
    expect(unknown.status).toBe(200)
    expect(await unknown.json()).toEqual({ accessMode: null, known: false })
    expect((await call('PUT', { accessMode: 'auto' }, other)).status).toBe(404)
    expect((await call('PUT', { accessMode: 'everything' })).status).toBe(400)
    const page = { ...appHeaders, Origin: 'https://evil.example' }
    expect((await call('GET', undefined, undefined, page)).status).toBe(403)
    expect(
      (await call('PUT', { accessMode: 'full' }, undefined, page)).status,
    ).toBe(403)
    expect(await (await call('GET')).json()).toEqual({ accessMode: null })
  })

  it('says so when the mode cannot be read, instead of naming one', async () => {
    const { call } = await setup()
    const spy = spyOn(
      DbConversationStore.prototype,
      'getAccessMode',
    ).mockRejectedValue(new Error('database is locked'))
    const response = await call('GET')
    spy.mockRestore()
    expect(response.status).toBe(503)
    expect(await response.json()).not.toHaveProperty('accessMode')
    expect((await call('GET')).status).toBe(200)
  })
})
