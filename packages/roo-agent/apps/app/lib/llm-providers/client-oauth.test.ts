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

  const device = {
    device_code: 'd',
    user_code: 'AB-12',
    verification_uri: 'https://sign-in.test/device',
    expires_in: 900,
    interval: 1,
  }

  function firstPoll() {
    const timer = spyOn(globalThis, 'setTimeout')
    const calls: (() => unknown)[] = []
    timer.mockImplementation(((callback: () => unknown) => {
      calls.push(callback)
      return 0
    }) as never)
    return { calls, timer }
  }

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

  it.each([
    ['access_denied', { error: 'access_denied' }, 'cancelled or denied'],
    ['expired_token', { error: 'expired_token' }, 'code expired'],
  ])(
    'tells the caller when the sign-in ends with %s',
    async (_, answer, expected) => {
      spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(answer))
      const { calls } = firstPoll()
      const onToken = mock((_token: unknown) => {})
      const onError = mock((_message: string) => {})
      startTokenPolling(auth, device, 'verifier', onToken, onError)
      expect(calls).toHaveLength(1)

      await calls[0]()

      expect(onToken).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0]?.[0]).toContain(expected)
      expect(calls).toHaveLength(1)
    },
  )

  it('tells the caller when the code has expired', async () => {
    const realNow = Date.now()
    let now = realNow
    spyOn(Date, 'now').mockImplementation(() => now)
    const { calls } = firstPoll()
    const onError = mock((_message: string) => {})
    startTokenPolling(
      auth,
      { ...device, expires_in: 30 },
      'verifier',
      () => {},
      onError,
    )
    now = realNow + 60_000

    await calls[0]()

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toContain('code expired')
    expect(calls).toHaveLength(1)
  })

  it('does not show the provider error code in the message', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'invalid_grant' }),
    )
    const { calls } = firstPoll()
    const onError = mock((_message: string) => {})
    startTokenPolling(auth, device, 'verifier', () => {}, onError)

    await calls[0]()

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toContain('Sign-in failed')
    expect(onError.mock.calls[0]?.[0]).not.toContain('invalid_grant')
    expect(calls).toHaveLength(1)
  })

  it('keeps polling quietly while the sign-in is still pending', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'authorization_pending' }),
    )
    const { calls } = firstPoll()
    const onError = mock((_message: string) => {})
    startTokenPolling(auth, device, 'verifier', () => {}, onError)

    await calls[0]()

    expect(onError).not.toHaveBeenCalled()
    expect(calls).toHaveLength(2)
  })
})
