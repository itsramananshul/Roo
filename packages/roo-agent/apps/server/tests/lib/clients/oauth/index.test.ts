/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getOAuthTokenManager,
  initializeOAuth,
  shutdownOAuth,
} from '../../../../src/lib/clients/oauth'
import { closeDb, initializeDb } from '../../../../src/lib/db'

describe('OAuth client setup', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    shutdownOAuth()
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  it('initializes a process token manager backed by the Roo database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-oauth-index-test-'))
    tempDirs.push(dir)
    const handle = initializeDb({
      dbPath: join(dir, 'db', 'roo.sqlite'),
    })

    const manager = initializeOAuth(handle.db, 'roo-1')

    expect(getOAuthTokenManager()).toBe(manager)
    expect(manager.getStatus('qwen-code')).toEqual({
      authenticated: false,
      email: undefined,
      provider: 'qwen-code',
    })

    manager.storeTokens('qwen-code', {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 3600,
    })

    expect(manager.getStatus('qwen-code')).toEqual({
      authenticated: true,
      email: undefined,
      provider: 'qwen-code',
      updatedAt: expect.any(Number),
    })
  })

  it.each([429, 503])(
    'keeps the sign-in when the refresh gets a temporary %i',
    async (status) => {
      const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
      storeExpiredTokens(manager)
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('busy', { status }),
      )
      try {
        await expect(manager.refreshIfExpired('qwen-code')).rejects.toThrow(
          `status ${status}`,
        )
      } finally {
        fetchSpy.mockRestore()
      }
      expect(manager.getStatus('qwen-code').authenticated).toBe(true)
    },
  )

  it.each([
    ['a firewall page', 403, '<html>Blocked by your network</html>'],
    ['a timeout', 408, ''],
    ['a missing page', 404, '{"error":"not_found"}'],
    ['a refusal about the app', 401, '{"error":"invalid_client"}'],
    ['a login page', 401, '<html>Your refresh token</html>'],
    ['an error with status 200', 200, '{"error":"server_error"}'],
    ['a web page with status 200', 200, '<html>Accept the Wi-Fi terms</html>'],
  ])('keeps the sign-in when the refresh gets %s', async (_, status, body) => {
    const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
    storeExpiredTokens(manager)
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(body, { status }),
    )
    try {
      await expect(manager.refreshIfExpired('qwen-code')).rejects.toThrow(
        `status ${status}`,
      )
    } finally {
      fetchSpy.mockRestore()
    }
    expect(manager.getStatus('qwen-code').authenticated).toBe(true)
  })

  it.each([
    ['the OAuth standard', 400, { error: 'invalid_grant' }],
    ['ChatGPT', 401, { error: { code: 'refresh_token_reused' } }],
    [
      'Qwen',
      400,
      {
        error: 'invalid_request',
        error_description: 'Invalid refresh token or client_id',
      },
    ],
    [
      'an ended ChatGPT session',
      400,
      {
        error: {
          message: 'Your session has ended. Please log in again.',
          code: 'app_session_terminated',
        },
      },
    ],
    [
      'an ended ChatGPT session with status 401',
      401,
      { error: { code: 'app_session_terminated' } },
    ],
    [
      'a ChatGPT answer without a code',
      401,
      {
        error: {
          message:
            'Could not validate your token. Please try signing in again.',
          code: null,
        },
      },
    ],
    ['an expired token', 401, { error: { code: 'token_expired' } }],
    ['a revoked token', 401, { error: { code: 'token_revoked' } }],
    ['a closed account', 401, { error: { code: 'account_deactivated' } }],
  ])(
    'signs out when the refresh token is rejected as in %s',
    async (_, status, body) => {
      const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
      storeExpiredTokens(manager)
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json(body, { status }),
      )
      try {
        await expect(manager.refreshIfExpired('qwen-code')).rejects.toThrow(
          'Please re-login',
        )
      } finally {
        fetchSpy.mockRestore()
      }
      expect(manager.getStatus('qwen-code').authenticated).toBe(false)
    },
  )

  it('uses the saved token when the renewal gets no answer', async () => {
    const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
    manager.storeTokens('qwen-code', {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 200,
    })
    let timeout: (() => void) | undefined
    const fetchSpy = spyOn(globalThis, 'fetch').mockReturnValue(
      new Promise<Response>(() => {}) as never,
    )
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
    ) => {
      timeout = callback
      return 1
    }) as never)
    try {
      const renewal = manager.refreshIfExpired('qwen-code')
      await Promise.resolve()
      if (!timeout) throw new Error('the renewal has no time limit')
      const signal = fetchSpy.mock.calls[0]?.[1]?.signal
      expect(signal).toBeInstanceOf(AbortSignal)
      timeout()
      const tokens = await Promise.race([
        renewal,
        Bun.sleep(500).then(() => null),
      ])
      expect(tokens?.accessToken).toBe('access-token')
      expect(manager.getStatus('qwen-code').authenticated).toBe(true)
    } finally {
      timerSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  it('uses the saved token when the renewal request fails while it is valid', async () => {
    const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
    manager.storeTokens('qwen-code', {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 200,
    })
    const fetchSpy = spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('network down'),
    )
    try {
      const tokens = await manager.refreshIfExpired('qwen-code')
      expect(tokens?.accessToken).toBe('access-token')
      expect(manager.getStatus('qwen-code').authenticated).toBe(true)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('stops waiting for a silent renewal once the token has expired', async () => {
    const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
    manager.storeTokens('qwen-code', {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 200,
    })
    const later = Date.now() + 200_000
    const nowSpy = spyOn(Date, 'now').mockReturnValue(later)
    let timeout: (() => void) | undefined
    const fetchSpy = spyOn(globalThis, 'fetch').mockReturnValue(
      new Promise<Response>(() => {}) as never,
    )
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
    ) => {
      timeout = callback
      return 1
    }) as never)
    try {
      const renewal = manager.refreshIfExpired('qwen-code')
      await Promise.resolve()
      if (!timeout) throw new Error('the renewal has no time limit')
      timeout()
      await expect(renewal).rejects.toThrow('could not renew')
      expect(manager.getStatus('qwen-code').authenticated).toBe(true)
    } finally {
      timerSpy.mockRestore()
      fetchSpy.mockRestore()
      nowSpy.mockRestore()
    }
  })

  describe('when the sign-in changes while an old one is being renewed', () => {
    const refused = () =>
      Response.json({ error: 'invalid_grant' }, { status: 400 })
    const renewed = () =>
      Response.json({
        access_token: 'renewed-old-access',
        refresh_token: 'renewed-old-refresh',
        expires_in: 3600,
      })

    /** Starts a renewal, runs `change` before the answer, then answers. */
    async function renewDuring(answer: Response, change: () => void) {
      let respond: (response: Response) => void = () => {}
      const fetchSpy = spyOn(globalThis, 'fetch').mockReturnValue(
        new Promise<Response>((resolve) => {
          respond = resolve
        }) as never,
      )
      try {
        const renewal = getOAuthTokenManager()?.refreshIfExpired('qwen-code')
        change()
        respond(answer)
        return await renewal
      } finally {
        fetchSpy.mockRestore()
      }
    }

    it.each([
      ['refused', refused],
      ['accepted', renewed],
    ])('keeps a newer sign-in when the renewal is %s', async (_, answer) => {
      const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
      storeExpiredTokens(manager)
      const tokens = await renewDuring(answer(), () =>
        manager.storeTokens('qwen-code', {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
          expiresIn: 3600,
        }),
      )
      expect(tokens?.accessToken).toBe('new-access')
      expect(manager.getTokens('qwen-code')?.refreshToken).toBe('new-refresh')
    })

    it('stays disconnected when the renewal is accepted', async () => {
      const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
      storeExpiredTokens(manager)
      const tokens = await renewDuring(renewed(), () =>
        manager.deleteTokens('qwen-code'),
      )
      expect(tokens).toBeNull()
      expect(manager.getStatus('qwen-code').authenticated).toBe(false)
    })

    async function timeoutDuring(
      change: (manager: ReturnType<typeof initializeOAuth>) => void,
    ) {
      const manager = initializeOAuth(initializeTestDb().db, 'roo-1')
      manager.storeTokens('qwen-code', {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: 200,
      })
      let timeout: (() => void) | undefined
      const fetchSpy = spyOn(globalThis, 'fetch').mockReturnValue(
        new Promise<Response>(() => {}) as never,
      )
      const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback: () => void,
      ) => {
        timeout = callback
        return 1
      }) as never)
      try {
        const renewal = manager.refreshIfExpired('qwen-code')
        await Promise.resolve()
        if (!timeout) throw new Error('the renewal has no time limit')
        change(manager)
        timeout()
        return { manager, tokens: await renewal }
      } finally {
        timerSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    }

    it('keeps a newer sign-in when the renewal times out', async () => {
      const { manager, tokens } = await timeoutDuring((manager) =>
        manager.storeTokens('qwen-code', {
          accessToken: 'fresh-access',
          refreshToken: 'fresh-refresh',
          expiresIn: 3600,
        }),
      )
      expect(tokens?.accessToken).toBe('fresh-access')
      expect(manager.getTokens('qwen-code')?.refreshToken).toBe('fresh-refresh')
    })

    it('stays disconnected when the renewal times out', async () => {
      const { manager, tokens } = await timeoutDuring((manager) =>
        manager.deleteTokens('qwen-code'),
      )
      expect(tokens).toBeNull()
      expect(manager.getStatus('qwen-code').authenticated).toBe(false)
    })
  })

  it('stops and clears the current process token manager', () => {
    const handle = initializeTestDb()
    const firstManager = initializeOAuth(handle.db, 'roo-1')
    const stopFirst = spyOn(firstManager, 'stopCallbackServer')

    const secondManager = initializeOAuth(handle.db, 'roo-2')

    expect(stopFirst).toHaveBeenCalledTimes(1)
    expect(getOAuthTokenManager()).toBe(secondManager)

    const stopSecond = spyOn(secondManager, 'stopCallbackServer')

    shutdownOAuth()

    expect(stopSecond).toHaveBeenCalledTimes(1)
    expect(getOAuthTokenManager()).toBeNull()
  })

  function storeExpiredTokens(manager: ReturnType<typeof initializeOAuth>) {
    manager.storeTokens('qwen-code', {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresIn: 1,
    })
  }

  function initializeTestDb() {
    const dir = mkdtempSync(join(tmpdir(), 'roo-oauth-index-test-'))
    tempDirs.push(dir)
    return initializeDb({
      dbPath: join(dir, 'db', 'roo.sqlite'),
    })
  }
})
