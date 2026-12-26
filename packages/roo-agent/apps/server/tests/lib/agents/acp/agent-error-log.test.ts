/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { AcpxError } from '@roo/acpx-ai-provider'
import { Hono } from 'hono'
import { createAcpxProbeRoutes } from '../../../../src/api/routes/acpx-probe'
import { createAgentRoutes } from '../../../../src/api/routes/agents'
import { createConversationRoutes } from '../../../../src/api/routes/conversations'
import { handleAppError } from '../../../../src/api/utils/error-handler'
import {
  AcpAgentModelError,
  AcpAgentPreparationError,
  AcpAgentSessionBusyError,
} from '../../../../src/lib/agents/acp/acp-agent-runtime'
import { RooAgentError } from '../../../../src/lib/agents/acp/roo-agent-error'
import {
  agentErrorLog,
  anyErrorLog,
} from '../../../../src/lib/agents/acp/start-failure'
import { logger } from '../../../../src/lib/logger'
import { logUnhandledRejection } from '../../../../src/lib/unhandled-rejection'

const FAKE_KEY = 'fake-key-0123456789'
const ID = '11111111-1111-4111-8111-111111111111'

/** What a chat turn throws: the agent's own words, without its error number. */
function agentError(): Error {
  const message = `API error 401: bad key ${FAKE_KEY}`
  return new AcpxError(message, {
    code: 'RUNTIME',
    cause: { code: 'RUNTIME', message },
  })
}

describe('agentErrorLog', () => {
  it('keeps the kind, the code and the name, not the words', () => {
    expect(agentErrorLog(agentError(), { agentName: 'My Agent' })).toEqual({
      error: 'My Agent failed. Its own words are left out of the log.',
      kind: 'AcpxError',
      code: 'RUNTIME',
      exitCode: undefined,
    })
  })

  it.each([
    ['a plain error', new Error(FAKE_KEY)],
    ['a string', FAKE_KEY],
    ['a code', Object.assign(new Error('x'), { code: FAKE_KEY })],
    ['a detail code', Object.assign(new Error('x'), { detailCode: FAKE_KEY })],
    ['an exit code', Object.assign(new Error('x'), { exitCode: FAKE_KEY })],
    ['a name', Object.assign(new Error('x'), { name: FAKE_KEY })],
    ['a cause', new Error('x', { cause: new Error(FAKE_KEY) })],
  ])('leaves out a key in %s', (_, error) => {
    expect(JSON.stringify(agentErrorLog(error))).not.toContain(FAKE_KEY)
  })

  it.each([
    new AcpAgentModelError('m', { cause: agentError() }),
    new AcpAgentPreparationError(),
    new AcpAgentSessionBusyError(),
    new RooAgentError('Unable to do it', { cause: agentError() }),
    new DOMException('Conversation stopped', 'AbortError'),
  ])("keeps the words of Roo's own %p", (error) => {
    expect(agentErrorLog(error)).toEqual({ error: error.message })
  })

  it('does not take an error for its own by its name', () => {
    const error = Object.assign(new Error(FAKE_KEY), {
      name: 'AcpAgentPreparationError',
    })
    expect(JSON.stringify(agentErrorLog(error))).not.toContain(FAKE_KEY)
  })
})

describe('anyErrorLog', () => {
  it('hides what an agent said and keeps every other error', () => {
    expect(JSON.stringify(anyErrorLog(agentError()))).not.toContain(FAKE_KEY)
    expect(anyErrorLog(new Error('disk is full'))).toEqual({
      error: 'disk is full',
    })
  })
})

describe('a place that logs an agent error', () => {
  const lines: string[] = []
  let spies: { mockRestore(): void }[]

  beforeEach(() => {
    lines.length = 0
    spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      spyOn(logger, level).mockImplementation((...entry: unknown[]) => {
        lines.push(JSON.stringify(entry))
      }),
    )
  })

  afterEach(() => {
    for (const spy of spies) spy.mockRestore()
  })

  const fail = async (): Promise<never> => {
    throw agentError()
  }
  const agent = { id: ID, name: 'My Agent', type: 'claude' }
  const store = {
    get: async () => agent,
    list: async () => [agent],
    update: async () => agent,
    delete: async () => true,
  } as never
  const json = (method: string, body: unknown) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  it.each([
    [
      'ACP probe wrapper crashed',
      () => createAcpxProbeRoutes({ probe: fail }),
      '/',
      json('POST', { type: 'claude' }),
    ],
    [
      'ACP agent scan failed',
      () => createAgentRoutes({ store, detectClis: fail }),
      '/scan',
      { method: 'POST' },
    ],
    [
      'ACP model probe crashed',
      () => createAgentRoutes({ store, probe: fail }),
      `/${ID}/models`,
      {},
    ],
    [
      'Failed to refresh updated ACP agent sessions',
      () => createAgentRoutes({ store, onUpdate: fail }),
      `/${ID}`,
      json('PUT', { name: 'My Agent' }),
    ],
    [
      'Failed to close deleted ACP agent sessions',
      () => createAgentRoutes({ store, onDelete: fail }),
      `/${ID}`,
      { method: 'DELETE' },
    ],
    [
      'Failed to stop the run of a deleted conversation',
      () => createConversationRoutes({ store, beforeDelete: fail }),
      `/${ID}`,
      { method: 'DELETE' },
    ],
    [
      'Unhandled Error',
      () => new Hono().get('/', fail).onError(handleAppError),
      '/',
      {},
    ],
  ] as [string, () => Hono, string, RequestInit][])(
    '%s: without its words',
    async (message, routes, path, init) => {
      await routes().request(path, init)
      const log = lines.join('\n')
      expect(log).toContain(message)
      expect(log).toContain('"code":"RUNTIME"')
      expect(log).not.toContain(FAKE_KEY)
    },
  )
  it('an unhandled rejection is logged without its words or stack', () => {
    logUnhandledRejection(agentError())
    expect(lines.join('\n')).toContain('"code":"RUNTIME"')
    expect(lines.join('\n')).not.toContain(FAKE_KEY)
    logUnhandledRejection(new Error('disk is full'))
    expect(lines.at(-1)).toContain('"error":"disk is full","stack":"')
  })
})
