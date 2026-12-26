/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Nobody can approve what they cannot read.
 */

import { expect, it } from 'bun:test'
import { createAskUserRoutes } from '../../../src/api/routes/ask-user'
import { answerForFullAccess } from '../../../src/api/services/access-mode-change'
import {
  AskUserBroker,
  MAX_SHOWN_QUESTION_CHARS,
} from '../../../src/lib/ask-user/ask-user-broker'

function asked(question: string) {
  const broker = new AskUserBroker()
  const { request, answer } = broker.ask({
    conversationId: 'c',
    kind: 'approval',
    question,
  })
  const post = (body: unknown) =>
    createAskUserRoutes({ broker }).request(`/${request.id}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { broker, request, answer, post }
}

it('shows a long approval in full', async () => {
  const question = `start ${'x'.repeat(50_000)}; rm -rf ~; ${'y'.repeat(40_000)} end`
  const { request, post } = asked(question)
  expect(request.question).toBe(question)
  expect(request.incomplete).toBeUndefined()
  expect((await post({ approved: true })).status).toBe(200)
})

it('takes no yes for one that is too long to show, but a no', async () => {
  const { request, answer, post } = asked(
    'x'.repeat(MAX_SHOWN_QUESTION_CHARS + 7),
  )
  expect(request.incomplete).toBe(true)
  expect(request.question).toEndWith(
    '\n[… 7 more characters. This is too long to show.]',
  )
  const refused = await post({ approved: true, unread: true })
  expect(refused.status).toBe(400)
  expect(await refused.json()).toEqual({
    error: 'This is too long to show, so it cannot be approved',
  })
  expect((await post({ approved: false })).status).toBe(200)
  expect(await answer).toEqual({ kind: 'approval', approved: false })
})

it('lets Full access go on, which asks for nothing', async () => {
  const { broker, answer } = asked('x'.repeat(MAX_SHOWN_QUESTION_CHARS + 1))
  answerForFullAccess(broker, 'c')
  expect(await answer).toMatchObject({ approved: true })
})
