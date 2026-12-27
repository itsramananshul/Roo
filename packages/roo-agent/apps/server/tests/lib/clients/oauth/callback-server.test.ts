import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { OAuthCallbackServer } from '../../../../src/lib/clients/oauth/callback-server'
import type { OAuthTokenManager } from '../../../../src/lib/clients/oauth/token-manager'

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe('OAuthCallbackServer', () => {
  it('drops the pending sign-in when the callback reports an error', async () => {
    const cancelPendingFlow = mock(() => {})
    const manager = {
      cancelPendingFlow,
      handleCallback: mock(async () => {}),
    } as unknown as OAuthTokenManager
    let handler: ((req: Request) => Response | Promise<Response>) | undefined
    const stop = mock(() => {})
    const serveSpy = spyOn(Bun, 'serve').mockImplementation(((options: {
      fetch: (req: Request) => Response | Promise<Response>
    }) => {
      handler = options.fetch
      return { stop }
    }) as never)
    spies.push(serveSpy)

    const server = new OAuthCallbackServer()
    server.setTokenManager(manager)
    await server.ensureRunning()
    const response = await handler?.(
      new Request(
        'http://127.0.0.1:1455/auth/callback?error=access_denied&state=st-1',
      ),
    )
    expect(response?.status).toBe(200)
    expect(cancelPendingFlow).toHaveBeenCalledWith('st-1')
  })
})
