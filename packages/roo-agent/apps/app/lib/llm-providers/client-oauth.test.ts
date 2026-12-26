import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { type ClientAuthConfig, startTokenPolling } from './client-oauth'

const auth: ClientAuthConfig = {
  deviceCodeEndpoint: 'https://sign-in.test/code',
  tokenEndpoint: 'https://sign-in.test/token',
  clientId: 'client',
  scopes: 'openid',
  requiresPKCE: true,
  contentType: 'form',
}

describe('startTokenPolling', () => {
  afterEach(() => mock.restore())

  // Qwen Code answers without an interval. That made the wait NaN, and the
  // browser then asks again without any pause.
  it('waits between polls when the site names no interval', () => {
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
      (() => 0) as never,
    )
    startTokenPolling(
      auth,
      {
        device_code: 'd',
        user_code: 'AB-12',
        verification_uri: 'https://sign-in.test/device',
        expires_in: 900,
      },
      'verifier',
      () => {},
    )
    expect(timer.mock.calls[0]?.[1]).toBe(8000)
  })
})
