import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { OAuthCallbackServer } from '../../../../src/lib/clients/oauth/callback-server'
import {
  OAuthTokenManager,
  type OAuthTokenStore,
  type StoredOAuthTokens,
} from '../../../../src/lib/clients/oauth/token-manager'
import { logger } from '../../../../src/lib/logger'

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function memoryStore(): OAuthTokenStore {
  const saved = new Map<string, StoredOAuthTokens>()
  return {
    upsertTokens: (_rooId, provider, tokens) => {
      saved.set(provider, tokens)
    },
    getTokens: (_rooId, provider) => saved.get(provider) ?? null,
    deleteTokens: (_rooId, provider) => {
      saved.delete(provider)
    },
    getStatus: (_rooId, provider) => ({
      authenticated: saved.has(provider),
      provider,
    }),
  }
}

function fakeCallbackServer() {
  return {
    ensureRunning: mock(async () => {}),
    stop: mock(() => {}),
    isRunning: mock(() => true),
  }
}

function managerWith(server: ReturnType<typeof fakeCallbackServer>) {
  return new OAuthTokenManager(
    memoryStore(),
    'roo-1',
    server as unknown as OAuthCallbackServer,
  )
}

describe('OAuthTokenManager callback server lifetime', () => {
  it('releases the port when a pending sign-in is cancelled', async () => {
    const server = fakeCallbackServer()
    const manager = managerWith(server)
    const url = await manager.generateAuthorizationUrl('chatgpt-pro')
    const state = new URL(url).searchParams.get('state') ?? ''
    expect(server.stop).not.toHaveBeenCalled()

    manager.cancelPendingFlow(state)
    expect(server.stop).toHaveBeenCalledTimes(1)
  })

  it('releases the port when the only pending sign-in expires', async () => {
    const server = fakeCallbackServer()
    const manager = managerWith(server)
    let expiry: (() => void) | undefined
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
    ) => {
      expiry = callback
      return 1
    }) as never)
    spies.push(timerSpy)
    const now = Date.now()
    const nowSpy = spyOn(Date, 'now').mockReturnValue(now)
    spies.push(nowSpy)

    await manager.generateAuthorizationUrl('chatgpt-pro')
    expect(expiry).toBeDefined()
    nowSpy.mockReturnValue(now + TIMEOUTS.OAUTH_FLOW_TTL + 10)
    expiry?.()
    expect(server.stop).toHaveBeenCalledTimes(1)
  })

  it('stops after finishing one sign-in when the other already expired', async () => {
    const server = fakeCallbackServer()
    const manager = managerWith(server)
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(
      (() => 1) as never,
    )
    spies.push(timerSpy)
    const base = Date.now()
    let now = base
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => now)
    spies.push(nowSpy)
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        access_token: 'token',
        refresh_token: 'refresh',
        expires_in: 3600,
      }),
    )
    spies.push(fetchSpy)

    const first = await manager.generateAuthorizationUrl('chatgpt-pro')
    const firstState = new URL(first).searchParams.get('state') ?? ''
    now = base + 1_000
    const second = await manager.generateAuthorizationUrl('chatgpt-pro')
    const secondState = new URL(second).searchParams.get('state') ?? ''
    expect(firstState).not.toBe(secondState)

    now = base + TIMEOUTS.OAUTH_FLOW_TTL + 500
    await manager.handleCallback('code', secondState)
    expect(server.stop).toHaveBeenCalledTimes(1)
  })

  it('does not write the account email to the log at sign-in', async () => {
    const server = fakeCallbackServer()
    const store = memoryStore()
    const manager = new OAuthTokenManager(
      store,
      'roo-1',
      server as unknown as OAuthCallbackServer,
    )
    const claims = btoa(JSON.stringify({ email: 'fake.person@example.com' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        access_token: `e30.${claims}.sig`,
        refresh_token: 'refresh',
        expires_in: 3600,
      }),
    )
    spies.push(fetchSpy)
    const info = spyOn(logger, 'info').mockImplementation(() => {})
    spies.push(info)

    const url = await manager.generateAuthorizationUrl('chatgpt-pro')
    const state = new URL(url).searchParams.get('state') ?? ''
    const { tokens } = await manager.handleCallback('code', state)
    expect(tokens.email).toBe('fake.person@example.com')
    expect(store.getTokens('roo-1', 'chatgpt-pro')?.email).toBe(
      'fake.person@example.com',
    )
    const logged = JSON.stringify(info.mock.calls)
    expect(logged).toContain('chatgpt-pro')
    expect(logged).not.toContain('fake.person@example.com')
  })
})
