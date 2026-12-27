import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import type { OAuthProviderFlowReturn } from './oauth-provider-flow.hooks'

const connected = mock((_title: string, _options?: unknown) => {})
const toastError = mock((_title: string, _options?: unknown) => {})
mock.module('sonner', () => ({
  toast: { error: toastError, info: () => {}, success: connected },
}))
const realHelpers = await import('@/lib/browser/helpers')
mock.module('@/lib/browser/helpers', () => ({
  ...realHelpers,
  getAgentServerUrl: async () => SERVER,
}))

const SERVER = 'http://127.0.0.1:9999'
const scope = globalThis as unknown as Record<string, unknown>
const { document, window } = parseHTML('<html><body></body></html>')
scope.document = document
scope.window = Object.assign(window, { open: () => null })
scope.IS_REACT_ACT_ENVIRONMENT = true

const { createRoot } = await import('react-dom/client')
const { useOAuthProviderFlow } = await import('./oauth-provider-flow.hooks')

const config = { providerType: 'chatgpt-pro', displayName: 'ChatGPT' } as const

type StoredSignIn = { authenticated: boolean; updatedAt?: number }

describe('signing in to ChatGPT', () => {
  let stored: StoredSignIn
  let poll: () => Promise<void>
  let flow: OAuthProviderFlowReturn
  let root: Root
  const saved = mock(async (_provider: LlmProviderConfig) => {})

  beforeEach(() => {
    saved.mockClear()
    connected.mockClear()
    spyOn(globalThis, 'fetch').mockImplementation((async (url: string) =>
      url.endsWith('/status')
        ? Response.json({ provider: 'chatgpt-pro', ...stored })
        : Response.json({ authorizationUrl: 'https://auth.test/' })) as never)
    // Polling runs when the test says so, not every two seconds.
    spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => Promise<void>,
    ) => {
      poll = callback
      return 0
    }) as never)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    mock.restore()
  })

  afterAll(() => {
    // Other test files may share this process: leave no page globals behind.
    delete scope.document
    delete scope.window
    delete scope.IS_REACT_ACT_ENVIRONMENT
  })

  async function startSignIn(before: StoredSignIn) {
    stored = before
    function Page() {
      flow = useOAuthProviderFlow(config, [], saved)
      return null
    }
    root = createRoot(document.createElement('div') as unknown as Element)
    await act(async () => root.render(createElement(Page)))
    await act(async () => flow.startOAuthFlow(SERVER))
    await act(async () => poll())
  }

  it('waits for the new sign-in while an old one is still saved', async () => {
    await startSignIn({ authenticated: true, updatedAt: 1000 })
    await act(async () => poll())
    expect(saved).not.toHaveBeenCalled()
    expect(connected).not.toHaveBeenCalled()

    stored = { authenticated: true, updatedAt: 2000 }
    await act(async () => poll())
    expect(saved).toHaveBeenCalledTimes(1)
    expect(connected).toHaveBeenCalledWith(
      'ChatGPT Connected',
      expect.anything(),
    )
  })

  it('accepts the first sign-in when none was saved', async () => {
    await startSignIn({ authenticated: false })
    expect(saved).not.toHaveBeenCalled()

    stored = { authenticated: true, updatedAt: 2000 }
    await act(async () => poll())
    expect(saved).toHaveBeenCalledTimes(1)
  })

  it('still connects with a server that sends no time', async () => {
    await startSignIn({ authenticated: true })
    expect(saved).toHaveBeenCalledTimes(1)
  })
})

describe('signing in with a device code', () => {
  const clientAuth = {
    deviceCodeEndpoint: 'https://sign-in.test/code',
    tokenEndpoint: 'https://sign-in.test/token',
    clientId: 'client',
    scopes: 'openid',
    requiresPKCE: false,
    contentType: 'json' as const,
  }
  let flow: OAuthProviderFlowReturn
  let root: Root
  const saved = mock(async (_provider: LlmProviderConfig) => {})
  const polls: (() => unknown)[] = []
  const realSetTimeout = globalThis.setTimeout

  beforeEach(() => {
    scope.document = document
    scope.window = Object.assign(window, { open: () => null })
    scope.IS_REACT_ACT_ENVIRONMENT = true
    saved.mockClear()
    toastError.mockClear()
    connected.mockClear()
    polls.length = 0
    spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
      if (url === clientAuth.deviceCodeEndpoint) {
        return Response.json({
          device_code: 'dev',
          user_code: 'AB-12',
          verification_uri: 'https://sign-in.test/device',
          expires_in: 900,
          interval: 1,
        })
      }
      if (url === clientAuth.tokenEndpoint) {
        return Response.json({ error: 'access_denied' })
      }
      return Response.json({ error: 'unexpected' }, { status: 404 })
    }) as never)
    spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === 'number' && ms >= 4000) {
        polls.push(callback)
        return 0
      }
      return realSetTimeout(callback, ms, ...args)
    }) as never)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    mock.restore()
  })

  afterAll(() => {
    delete scope.document
    delete scope.window
    delete scope.IS_REACT_ACT_ENVIRONMENT
  })

  it('closes the code box and says the sign-in was refused', async () => {
    function Page() {
      flow = useOAuthProviderFlow(
        {
          providerType: 'qwen-code',
          displayName: 'Qwen Code',
          clientAuth,
        },
        [],
        saved,
      )
      return null
    }
    root = createRoot(document.createElement('div') as unknown as Element)
    await act(async () => root.render(createElement(Page)))
    await act(async () => flow.startOAuthFlow(SERVER))
    expect(flow.pendingDeviceCode?.userCode).toBe('AB-12')
    expect(polls).toHaveLength(1)

    await act(async () => {
      await polls[0]?.()
    })

    expect(flow.pendingDeviceCode).toBeNull()
    expect(toastError).toHaveBeenCalledWith(
      'Failed to sign in to Qwen Code',
      expect.objectContaining({
        description: expect.stringContaining('cancelled or denied'),
      }),
    )
    expect(saved).not.toHaveBeenCalled()
    expect(connected).not.toHaveBeenCalled()
  })

  it('ignores a refused old attempt after a new sign-in starts', async () => {
    function Page() {
      flow = useOAuthProviderFlow(
        {
          providerType: 'qwen-code',
          displayName: 'Qwen Code',
          clientAuth,
        },
        [],
        saved,
      )
      return null
    }
    root = createRoot(document.createElement('div') as unknown as Element)
    await act(async () => root.render(createElement(Page)))
    await act(async () => flow.startOAuthFlow(SERVER))
    expect(polls).toHaveLength(1)

    await act(async () => flow.clearDeviceCode())
    await act(async () => flow.startOAuthFlow(SERVER))
    expect(flow.pendingDeviceCode?.userCode).toBe('AB-12')
    expect(polls).toHaveLength(2)

    await act(async () => {
      await polls[0]?.()
    })

    expect(flow.pendingDeviceCode?.userCode).toBe('AB-12')
    expect(toastError).not.toHaveBeenCalled()
  })
})
