/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import {
  CLAUDE,
  holdReply,
  mountSession,
  resetServer,
  savedConversation,
  server,
  shownTexts,
} from './chat-session.test-harness'

// Loaded after the harness has installed the extension storage.
const { conversationPanelSelectionsStorage, requestedConversationStorage } =
  await import('@/lib/browser/conversationPanelStorage')

const CHAT = '00000000-0000-4000-8000-00000000000a'
const OTHER = '00000000-0000-4000-8000-00000000000b'
/** The harness mounts the panel of this tab. */
const PANEL_TAB = 7

/** A click on the notification of a question `CHAT` asked. */
const request = (tabId = PANEL_TAB, at = Date.now()) =>
  requestedConversationStorage.setValue({
    tabId,
    conversationId: CHAT,
    at,
  })

/** The chat works on its first step, so nothing of it is saved. */
function askInFirstStep(fields: Record<string, unknown> = {}) {
  server.runs.set(CHAT, {
    conversationId: CHAT,
    runId: 'r1',
    status: 'running',
    messages: [
      {
        id: 'm1',
        role: 'user',
        parts: [{ type: 'text', text: 'Delete the old invoices' }],
      },
    ],
    ...fields,
  })
  server.follow = holdReply
}

beforeEach(resetServer)

describe('a conversation asked for outside the panel', () => {
  it('opens with its live run in a panel that is just mounting', async () => {
    askInFirstStep({ target: { type: 'claude', agentId: CLAUDE.id } })
    await request()
    const panel = await mountSession()
    await panel.settle()

    expect(panel.session().conversationId).toBe(CHAT)
    expect(shownTexts(panel.session().messages)[0]).toBe(
      'user: Delete the old invoices',
    )
    // Live, so the panel looks for the question and shows its card.
    expect(panel.session().status).toBe('streaming')
    expect(panel.session().selectedProvider?.id).toBe(CLAUDE.id)
    await panel.unmount()

    // Taken: the request is cleared, so only the tab's remembered chat could
    // open it again.
    expect(await requestedConversationStorage.getValue()).toBeNull()
    await conversationPanelSelectionsStorage.setValue({})
    expect(await conversationPanelSelectionsStorage.getValue()).toEqual({})
    const later = await mountSession()
    expect(later.session().conversationId).not.toBe(CHAT)
    await later.unmount()
  })

  it('opens in a panel that shows another chat, which is kept', async () => {
    savedConversation({ id: OTHER, targetType: 'browseros' }, 'hi', 'hello')
    savedConversation({ id: CHAT, targetType: 'browseros' }, 'tidy up', 'ok')
    const panel = await mountSession(undefined, `/?conversationId=${OTHER}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(OTHER)

    await panel.run(() => request())
    await panel.settle()
    expect(panel.session().conversationId).toBe(CHAT)
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: tidy up',
      'assistant: ok',
    ])
    expect(server.requests).not.toContain(`DELETE /chat/${OTHER}`)
    await panel.unmount()
  })

  it('leaves the panels of other tabs and old requests alone', async () => {
    askInFirstStep()
    await request(PANEL_TAB, Date.now() - 60_000)
    const panel = await mountSession()
    await panel.run(() => request(8))
    expect(panel.session().conversationId).not.toBe(CHAT)
    expect(panel.session().messages).toEqual([])
    await panel.unmount()
  })

  it('never saves an incognito chat it opens in a normal window', async () => {
    askInFirstStep({ incognito: true })
    await request()
    const panel = await mountSession()
    await panel.settle()
    expect(panel.session().conversationId).toBe(CHAT)
    expect(panel.session().isIncognito).toBe(true)

    server.runs.clear()
    await panel.run((s) => s.stop())
    await panel.run((s) => s.sendMessage({ text: 'and now?' }))
    expect(server.turns.map((turn) => turn.persist)).toEqual([false])

    await panel.run((s) => s.resetConversation())
    expect(panel.session().isIncognito).toBe(false)
    await panel.unmount()
  })
})
