/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { SessionNotFoundError } from '../../../src/agent/errors'
import { handleAppError } from '../../../src/api/utils/error-handler'

function app() {
  const hono = new Hono()
  hono.post('/json', zValidator('json', z.object({ name: z.string() })), (c) =>
    c.json({ ok: true }),
  )
  hono.get('/teapot', () => {
    throw new HTTPException(418, { message: 'short and stout' })
  })
  hono.get('/session', () => {
    throw new SessionNotFoundError('abc')
  })
  hono.get('/boom', () => {
    throw new Error('kaboom')
  })
  hono.onError(handleAppError)
  return hono
}

describe('handleAppError', () => {
  it('answers a malformed JSON body with 400, not 500', async () => {
    const res = await app().request('/json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name": ',
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { statusCode: number } }
    expect(body.error.statusCode).toBe(400)
  })

  it('passes any HTTPException status through', async () => {
    const res = await app().request('/teapot')
    expect(res.status).toBe(418)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('short and stout')
  })

  it('keeps the agent error envelope and status', async () => {
    const res = await app().request('/session')
    expect(res.status).toBe(404)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('SESSION_NOT_FOUND')
  })

  it('still reports an unexpected error as a 500', async () => {
    const res = await app().request('/boom')
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: { name: string } }
    expect(body.error.name).toBe('InternalServerError')
  })
})
