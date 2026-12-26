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

const connected = mock((_title: string) => {})
mock.module('sonner', () => ({
  toast: { error: () => {}, info: () => {}, success: connected },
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
