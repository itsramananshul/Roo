/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import {
  mountSession,
  OPENAI,
  resetServer,
  savedConversation,
  server,
  shownTexts,
} from './chat-session.test-harness'

beforeEach(resetServer)

describe('a chat in the side panel', () => {
  it('sends to the selected provider and shows the reply', async () => {
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(server.turns).toHaveLength(1)
    expect(server.turns[0]).toMatchObject({
      message: 'hello',
      target: { type: 'browseros', providerId: OPENAI.id },
    })
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: hello',
      'assistant: ok',
    ])
    await panel.unmount()
  })
})

describe('an error in the chat', () => {
  it('is gone in a new conversation', async () => {
    server.answer = () => ({ status: 500, error: 'boom' })
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(panel.session().chatError).toBeDefined()
    await panel.run((s) => s.resetConversation())
    expect(panel.session().messages).toEqual([])
    expect(panel.session().chatError).toBeUndefined()
    await panel.unmount()
  })

  it('is gone when another conversation is opened', async () => {
    const id = '00000000-0000-4000-8000-00000000000b'
    savedConversation({ id, targetType: 'browseros' }, 'old', 'answer')
    server.answer = () => ({ status: 500, error: 'boom' })
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    await panel.run((s) => s.openConversation(id))
    await panel.settle()
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: old',
      'assistant: answer',
    ])
    expect(panel.session().chatError).toBeUndefined()
    await panel.unmount()
  })
})
