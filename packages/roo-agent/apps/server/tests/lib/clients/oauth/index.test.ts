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
