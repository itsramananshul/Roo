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
import {
  markAgentError,
  markAgentErrors,
} from '../../../../src/lib/agents/acp/agent-errors'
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

function parseError(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    return error
  }
}

describe('agentErrorLog', () => {
  it('keeps the kind, the code and the name, not the words', () => {
    expect(agentErrorLog(agentError(), { agentName: 'My Agent' })).toEqual({
      error: 'My Agent failed. Its own words are left out of the log.',
      kind: 'AcpxError',
      code: 'RUNTIME',
      exitCode: undefined,
      at: expect.arrayContaining([
        expect.stringMatching(/^agent-error-log\.test\.ts:\d+:\d+$/),
      ]),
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
  it.each([
    ['a plain error', new Error('CDP not connected')],
    ['a wrapped one', new Error('No page', { cause: new Error('gone') })],
    ['one with a code', Object.assign(new Error('no'), { code: 'ENOENT' })],
    ['one with a number', Object.assign(new Error('no'), { code: -32000 })],
    ['a bug', new TypeError('x is not a function')],
  ])("keeps the words and the stack of Roo's own: %s", (_, error) => {
    expect(anyErrorLog(error)).toEqual({
      error: error.message,
      stack: error.stack,
    })
  })

  it('keeps the words of an error Roo made about an agent', () => {
    expect(anyErrorLog(new RooAgentError('Unable to do it'))).toEqual({
      error: 'Unable to do it',
    })
  })

  // None of these were seen where the agents' errors come in.
  it.each([
    ["a library's own kind", agentError()],
    [
      'an answer of an agent',
      Object.assign(new Error(FAKE_KEY), {
        name: 'RequestError',
        code: FAKE_KEY,
      }),
    ],
    ['a string', FAKE_KEY],
    ['an object', { message: FAKE_KEY }],
    ['a text that could not be read', parseError(`{"a": ${FAKE_KEY}}`)],
  ])('hides the words of %s', (_, error) => {
    expect(JSON.stringify(anyErrorLog(error))).not.toContain('fake')
  })

  it('says what could not be read without quoting it', () => {
    expect(anyErrorLog(parseError(`{"a": ${FAKE_KEY}}`))).toEqual({
      error: 'JSON Parse error: Unexpected identifier',
      kind: 'SyntaxError',
      at: expect.any(Array),
    })
  })

  describe('after an agent failed', () => {
    const SECRET = 'sk-Marked9876543210'
    const words = `API error 401: bad key ${SECRET} for\nthe "second" line`
    const marked = Object.assign(new Error(words), {
      data: { nested: [{ details: 'only-in-data-55512345' }] },
    })
    markAgentError(marked)

    it.each([
      ['the error itself', marked],
      ['an error with it as its cause', new Error('x', { cause: marked })],
      ['its text as a plain error', new Error(words)],
      ['a bug that quotes it', new TypeError(`Failed: ${words}`)],
      ['its text in quotes', new Error(JSON.stringify({ e: words }))],
      ['one line of it', new Error('No: the "second" line')],
      ['only the key', new Error(`x=${SECRET}`)],
      ['the key glued to words', new Error(`bad${SECRET}bad`)],
      ['the start of it', new Error(words.slice(0, 34))],
      ['its data', new Error('no only-in-data-55512345')],
    ])('hides the words of %s', (_, error) => {
      const log = JSON.stringify(anyErrorLog(error))
      expect(log).toContain('left out of the log')
      expect(log).not.toContain('Marked')
      expect(log).not.toContain('line')
      expect(log).not.toContain('only-in')
    })

    it('says where such an error came from, and its code', () => {
      const error = Object.assign(new Error(words), { code: 'ENOENT' })
      expect(anyErrorLog(error)).toEqual({
        error: 'The agent failed. Its own words are left out of the log.',
        kind: 'Error',
        code: 'ENOENT',
        at: expect.arrayContaining([
          expect.stringMatching(/^agent-error-log\.test\.ts:\d+:\d+$/),
        ]),
      })
    })

    it("still keeps the words of Roo's own errors", () => {
      for (const text of ['CDP not connected', 'API error', 'No line 2'])
        expect(anyErrorLog(new Error(text)).error).toBe(text)
    })

    it.each([
      [
        'a message that looks like a stack',
        () => new Error(`x\n    at ${SECRET} (/a/${SECRET}.ts:1:1)`),
      ],
      [
        'a message changed later',
        () => {
          const error = new Error(`x\n    at (/a/${SECRET}.ts:1:1)`)
          void error.stack
          error.message = 'y'
          return error
        },
      ],
      [
        'a message emptied later',
        () => {
          const error = new Error(`x\n    at (/a/${SECRET}.ts:1:1)`)
          void error.stack
          error.message = ''
          return error
        },
      ],
      [
        'a stack of its own',
        () =>
          Object.assign(new Error('x'), {
            stack: `Error: x\n    at ${SECRET}:1:1\n    at f (${SECRET}:1:1)`,
          }),
      ],
    ])('leaves out a key in %s', (_, make) => {
      expect(JSON.stringify(anyErrorLog(make()))).not.toContain(SECRET)
    })
  })

  it('forgets old words, but never the newest', () => {
    const big = (key: string) => `${'x '.repeat(400_000)}${key}`
    markAgentError(new Error(big('first-key-111222333')))
    markAgentError(new Error(big('second-key-444555666')))
    const log = (key: string) => anyErrorLog(new Error(`no ${key}`)).error
    expect(log('first-key-111222333')).toBe('no first-key-111222333')
    expect(log('second-key-444555666')).not.toContain('second-key')
  })
})

describe('markAgentErrors', () => {
  it('marks what the calls of an object fail with, and changes no answer', async () => {
    const late = new Error('late-7654321-key')
    const early = new Error('early-7654321-key')
    class Agent {
      #name = 'me'
      runtime = {}
      name = () => this.#name
      ask = async () => this.#name
      fail = async () => {
        throw late
      }
      throws() {
        throw early
      }
    }
    const agent = markAgentErrors(new Agent())
    expect(agent.name()).toBe('me')
    expect(await agent.ask()).toBe('me')
    expect(agent.runtime).toBe(agent.runtime)
    await expect(agent.fail()).rejects.toBe(late)
    expect(() => agent.throws()).toThrow(early)
    for (const error of [late, early])
      expect(anyErrorLog(error).error).not.toContain('key')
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

  it.each([
    ['of an agent', () => agentError(), '"code":"RUNTIME"'],
    [
      "with an agent's text",
      () => {
        markAgentError(agentError())
        return new Error(`No answer: ${agentError().message}`)
      },
      '"kind":"Error"',
    ],
  ])('a catch-all: without the words of an error %s', async (_, make, kept) => {
    const error = make()
    logUnhandledRejection(error)
    await new Hono()
      .get('/', () => {
        throw error
      })
      .onError(handleAppError)
      .request('/')
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).toContain(kept)
      expect(line).toContain('"at":["agent-error-log.test.ts:')
      expect(line).not.toContain(FAKE_KEY)
    }
  })

  it.each([
    new Error('CDP not connected'),
    new TypeError('x is not a function'),
  ])(
    "a catch-all: with the words and the stack of Roo's own %p",
    async (bug) => {
      logUnhandledRejection(bug)
      await new Hono()
        .get('/', () => {
          throw bug
        })
        .onError(handleAppError)
        .request('/')
      expect(lines).toHaveLength(2)
      for (const line of lines)
        expect(line).toContain(`"error":"${bug.message}","stack":"`)
    },
  )
})
