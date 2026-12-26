import { describe, expect, it } from 'bun:test'
import { createOAuthRoutes } from '../../../src/api/routes/oauth'
import type { OAuthTokenManager } from '../../../src/lib/clients/oauth/token-manager'

describe('GET /oauth/:provider/start', () => {
  // The extension's fetch() would follow a redirect to the sign-in site with
  // the headers it sends to this server.
  it('answers with the sign-in address instead of redirecting to it', async () => {
    const authorizationUrl = 'https://auth.example.test/authorize?state=1'
    const routes = createOAuthRoutes({
      tokenManager: {
        generateAuthorizationUrl: async () => authorizationUrl,
      } as unknown as OAuthTokenManager,
    })
    const response = await routes.request('/chatgpt-pro/start')
    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(await response.json()).toEqual({ authorizationUrl })
  })
})
