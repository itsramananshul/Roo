/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import {
  holdReply,
  mountTree,
  resetServer,
  server,
} from '../chat/chat-session.test-harness'

const { ChatSessionProvider } = await import(
  '@/modules/chat/chat-session-context'
)
const { useChatActions } = await import('./chat-actions.hooks')

type Actions = ReturnType<typeof useChatActions>

let actions: Actions
function Probe() {
  actions = useChatActions()
  return null
}

const goalPosts = () =>
  server.requests.filter(
    (request) => request.startsWith('POST ') && request.endsWith('/goal'),
  )
const submit = () => actions.handleSubmit({ preventDefault() {} } as never)

let mounted: Awaited<ReturnType<typeof mountTree>>
beforeEach(async () => {
  await resetServer()
  mounted = await mountTree(
    createElement(ChatSessionProvider, null, createElement(Probe)),
  )
})
afterEach(() => mounted.unmount())

describe('goal commands in the full-page chat actions', () => {
  it('sets the goal and sends only its text as the turn', async () => {
    await mounted.run(() => actions.setInput('/goal export invoices'))
    await mounted.run(submit)
    await mounted.settle()
    expect(server.turns.map((turn) => turn.message)).toEqual([
      'export invoices',
    ])
    expect(goalPosts()).toHaveLength(1)
    expect(actions.input).toBe('')
  })

  it('keeps a goal the server refused and sends nothing', async () => {
    server.goalStatus = 500
    const draft = `/goal ${'x'.repeat(4001)}`
    await mounted.run(() => actions.setInput(draft))
    await mounted.run(submit)
    await mounted.settle()
    expect(server.turns).toEqual([])
    expect(actions.input).toBe(draft)
  })

  it('clears the goal on /goal off without sending a turn', async () => {
    await mounted.run(() => actions.setInput('/goal off'))
    await mounted.run(submit)
    await mounted.settle()
    expect(server.turns).toEqual([])
    expect(goalPosts()).toHaveLength(1)
    expect(actions.input).toBe('')
  })

  it('reports status for a bare /goal without sending a turn', async () => {
    await mounted.run(() => actions.setInput('/goal'))
    await mounted.run(submit)
    await mounted.settle()
    expect(server.turns).toEqual([])
    expect(goalPosts()).toHaveLength(0)
    expect(actions.input).toBe('')
  })

  it('saves the goal before handing it to a streaming run', async () => {
    server.answer = holdReply
    await mounted.run(() => actions.setInput('start the goal'))
    await mounted.run(submit)
    await mounted.settle()
    expect(actions.status).toBe('streaming')
    await mounted.run(() => actions.setInput('/goal export invoices'))
    await mounted.run(submit)
    await mounted.settle()
    const goalAt = server.requests.findIndex(
      (request) => request.startsWith('POST ') && request.endsWith('/goal'),
    )
    const steerAt = server.requests.findIndex(
      (request) => request.startsWith('POST ') && request.endsWith('/steer'),
    )
    expect(goalAt).toBeGreaterThanOrEqual(0)
    expect(steerAt).toBeGreaterThan(goalAt)
    expect(server.steered).toContain('export invoices')
  })
})
