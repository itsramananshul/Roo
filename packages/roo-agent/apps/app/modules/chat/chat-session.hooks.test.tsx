/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import type { UIMessage } from 'ai'
import { createAITabAction, createRooAction } from '@/lib/chat-actions/types'
import {
  CLAUDE,
  connected,
  holdReply,
  mountSession,
  OPENAI,
  resetServer,
  routeRunToPanel,
  savedConversation,
  server,
  shownTexts,
  unroutePanel,
} from './chat-session.test-harness'

beforeEach(resetServer)

function said(role: 'user' | 'assistant', text: string, id?: string) {
  return {
    id: id ?? crypto.randomUUID(),
    role,
    parts: [{ type: 'text', text }],
  } as UIMessage
}

/** What the server says of a conversation's latest run. */
function runIs(
  conversationId: string,
  status: 'running' | 'completed' | 'failed',
  ...messages: UIMessage[]
) {
  server.runs.set(conversationId, {
    conversationId,
    runId: 'run-1',
    status,
    messages,
  })
}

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

describe('an old chat reopened in the side panel', () => {
  const id = '00000000-0000-4000-8000-00000000000a'

  it('continues on the CLI agent it ran on, not the selected provider', async () => {
    savedConversation(
      { id, targetType: 'claude', agentId: CLAUDE.id },
      'plan my trip',
      'Plan',
    )
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    await panel.run((s) => s.sendMessage({ text: 'and the hotel?' }))
    expect(server.turns[0]?.conversationId).toBe(id)
    expect(server.turns[0]?.target).toEqual({
      type: 'claude',
      agentId: CLAUDE.id,
    })
    // The saved choice for new chats is untouched.
    expect(connected.defaultId).toBe(OPENAI.id)
    await panel.unmount()
  })

  it('continues on its provider while a CLI agent is selected', async () => {
    connected.defaultId = CLAUDE.id
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'plan my trip',
      'Plan',
    )
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    await panel.run((s) => s.sendMessage({ text: 'and the hotel?' }))
    expect(server.turns[0]?.target).toEqual({
      type: 'browseros',
      providerId: OPENAI.id,
    })
    await panel.unmount()
  })

  it('continues on its own agent when the panel reconnects to its tab', async () => {
    await routeRunToPanel({
      conversationId: id,
      runId: 'run-1',
      status: 'completed',
      messages: [
        { id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'yo' }] },
      ],
      target: { type: 'claude', agentId: CLAUDE.id },
    })
    const panel = await mountSession()
    await panel.settle()
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: hi',
      'assistant: yo',
    ])
    await panel.run((s) => s.sendMessage({ text: 'more' }))
    expect(server.turns[0]?.conversationId).toBe(id)
    expect(server.turns[0]?.target).toEqual({
      type: 'claude',
      agentId: CLAUDE.id,
    })
    await panel.unmount()
  })

  it('gives the next new chat the selected provider again', async () => {
    savedConversation(
      { id, targetType: 'claude', agentId: CLAUDE.id },
      'plan my trip',
      'Plan',
    )
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    await panel.run((s) => s.resetConversation())
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(server.turns[0]?.target).toEqual({
      type: 'browseros',
      providerId: OPENAI.id,
    })
    await panel.unmount()
  })
})

describe('the agent of an old chat', () => {
  const id = '00000000-0000-4000-8000-00000000000a'
  const toOpenAi = { type: 'browseros', providerId: OPENAI.id }

  it('is left behind when that chat is deleted elsewhere', async () => {
    await routeRunToPanel({
      conversationId: id,
      runId: 'run-1',
      status: 'completed',
      messages: [said('user', 'hi'), said('assistant', 'yo')],
      target: { type: 'claude', agentId: CLAUDE.id },
    })
    const panel = await mountSession()
    await panel.settle()
    expect(panel.session().selectedProvider?.id).toBe(CLAUDE.id)
    server.runs.clear()
    await panel.run(unroutePanel)
    expect(panel.session().messages).toEqual([])
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(server.turns[0]?.target).toEqual(toOpenAi)
    await panel.unmount()
  })

  it('does not take over an old chat whose own agent is gone', async () => {
    const gone = '00000000-0000-4000-8000-00000000000c'
    savedConversation(
      { id, targetType: 'claude', agentId: CLAUDE.id },
      'plan my trip',
      'Plan',
    )
    savedConversation(
      { id: gone, targetType: 'codex', agentId: 'deleted-agent' },
      'fix the bug',
      'Fixed',
    )
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    await panel.run((s) => s.openConversation(gone))
    await panel.settle()
    await panel.run((s) => s.sendMessage({ text: 'and the tests?' }))
    expect(server.turns[0]?.conversationId).toBe(gone)
    expect(server.turns[0]?.target).toEqual(toOpenAi)
    await panel.unmount()
  })

  it('does not take over an old chat whose own provider is gone', async () => {
    const other = { id: 'openai-2', type: 'openai', name: 'Work' }
    const gone = '00000000-0000-4000-8000-00000000000d'
    connected.providers = [OPENAI, other]
    savedConversation(
      { id, targetType: 'browseros', providerId: other.id },
      'plan my trip',
      'Plan',
    )
    savedConversation(
      { id: gone, targetType: 'browseros', providerId: 'deleted' },
      'fix the bug',
      'Fixed',
    )
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    expect(panel.session().selectedProvider?.id).toBe(other.id)
    await panel.run((s) => s.openConversation(gone))
    await panel.settle()
    await panel.run((s) => s.sendMessage({ text: 'and the tests?' }))
    expect(server.turns[0]?.target).toEqual(toOpenAi)
    connected.providers = [OPENAI]
    await panel.unmount()
  })

  it('does not land on a new chat when the agents load late', async () => {
    connected.loading = true
    await routeRunToPanel({
      conversationId: id,
      runId: 'run-1',
      status: 'completed',
      messages: [said('user', 'hi'), said('assistant', 'yo')],
      target: { type: 'claude', agentId: CLAUDE.id },
    })
    const panel = await mountSession()
    await panel.settle()
    expect(panel.session().messages).toHaveLength(2)
    await panel.run((s) => s.resetConversation())
    connected.loading = false
    // Any render reads the list that has loaded now.
    await panel.run((s) => s.setMemoryEnabled(false))
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    expect(server.turns[0]?.target).toEqual(toOpenAi)
    await panel.unmount()
  })
})

describe('an old chat whose agent was deleted', () => {
  const id = '00000000-0000-4000-8000-0000000000e1'
  const toOpenAi = { type: 'browseros', providerId: OPENAI.id }
  const toClaude = { type: 'claude', agentId: CLAUDE.id }
  const claudeOption = { id: CLAUDE.id, name: 'Claude Code', kind: 'acp' }
  const saveOrphan = () =>
    savedConversation(
      { id, targetType: 'codex', agentId: 'deleted-agent' },
      'fix the bug',
      'Fixed',
    )

  for (const origin of ['newtab', 'sidepanel'] as const) {
    it(`goes on with the agent for new chats (${origin})`, async () => {
      saveOrphan()
      const view = await mountSession({ origin }, `/?conversationId=${id}`)
      await view.settle()
      expect(view.session().restoreError).toBeNull()
      expect(view.session().canSend).toBe(true)
      expect(view.session().lostTarget).toBe('acp')
      expect(view.session().selectedProvider?.id).toBe(OPENAI.id)

      await view.run((s) => s.sendMessage({ text: 'and the tests?' }))
      expect(server.turns[0]).toMatchObject({
        conversationId: id,
        target: toOpenAi,
      })
      expect(shownTexts(view.session().messages)).toEqual([
        'user: fix the bug',
        'assistant: Fixed',
        'user: and the tests?',
        'assistant: ok',
      ])
      // It belongs to the one that answered now.
      expect(view.session().lostTarget).toBeUndefined()
      await view.unmount()
    })

    it(`goes on with the one the user picks (${origin})`, async () => {
      saveOrphan()
      const view = await mountSession({ origin }, `/?conversationId=${id}`)
      await view.settle()
      await view.run((s) => s.handleSelectProvider(claudeOption as never))
      expect(view.session().conversationId).toBe(id)
      expect(view.session().messages).toHaveLength(2)
      expect(view.session().selectedProvider?.id).toBe(CLAUDE.id)
      // Picked for this chat only.
      expect(connected.defaultId).toBe(OPENAI.id)

      await view.run((s) => s.sendMessage({ text: 'and the tests?' }))
      expect(server.turns[0]).toMatchObject({
        conversationId: id,
        target: toClaude,
      })
      await view.unmount()
    })
  }

  it('is noticed when the agent is deleted while the chat is open', async () => {
    savedConversation(
      { id, targetType: 'claude', agentId: CLAUDE.id },
      'plan my trip',
      'Plan',
    )
    const view = await mountSession(undefined, `/?conversationId=${id}`)
    await view.settle()
    expect(view.session().lostTarget).toBeUndefined()
    connected.agents = []
    // Any render reads the list without it.
    await view.run((s) => s.setMemoryEnabled(false))
    expect(view.session().lostTarget).toBe('acp')
    expect(view.session().selectedProvider?.id).toBe(OPENAI.id)
    await view.run((s) => s.sendMessage({ text: 'and the hotel?' }))
    expect(server.turns[0]).toMatchObject({
      conversationId: id,
      target: toOpenAi,
    })
    connected.agents = [CLAUDE]
    await view.unmount()
  })

  it('is said of a deleted model too', async () => {
    savedConversation(
      { id, targetType: 'browseros', providerId: 'deleted' },
      'fix the bug',
      'Fixed',
    )
    const view = await mountSession(undefined, `/?conversationId=${id}`)
    await view.settle()
    expect(view.session().lostTarget).toBe('llm')
    await view.unmount()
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

describe('messages waiting for a working agent', () => {
  const id = '00000000-0000-4000-8000-00000000000e'

  it('stay with their chat when another one is opened', async () => {
    savedConversation({ id, targetType: 'browseros' }, 'old', 'answer')
    server.answer = holdReply
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    await panel.run((s) => s.steerMessage({ text: 'and this' }))
    expect(panel.session().pendingSteers).toHaveLength(1)
    await panel.run((s) => s.openConversation(id))
    await panel.settle()
    expect(panel.session().conversationId).toBe(id)
    expect(panel.session().pendingSteers).toEqual([])
    await panel.unmount()
  })

  it('are shown in their place after coming back to their chat', async () => {
    savedConversation({ id, targetType: 'browseros' }, 'old', 'answer')
    server.answer = holdReply
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    const chat = panel.session().conversationId
    await panel.run((s) => s.steerMessage({ text: 'and this' }))
    await panel.run((s) => s.openConversation(id))
    await panel.settle()

    savedConversation({ id: chat, targetType: 'browseros' }, 'hello')
    runIs(chat, 'running', said('user', 'hello'))
    let finish = () => {}
    server.follow = () => {
      const stream = new TransformStream<Uint8Array, Uint8Array>()
      const writer = stream.writable.getWriter()
      const send = (chunk: object) =>
        writer.write(
          new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`),
        )
      void send({ type: 'start', messageId: 'r1' })
      void send({ type: 'text-start', id: 't' })
      void send({ type: 'text-delta', id: 't', delta: 'one two' })
      finish = () => {
        void send({ type: 'text-end', id: 't' })
        void send({ type: 'finish' })
        void writer.close()
      }
      return new Response(stream.readable, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }
    await panel.run((s) => s.openConversation(chat))
    await panel.settle()
    expect(panel.session().status).toBe('streaming')

    runIs(
      chat,
      'completed',
      said('user', 'hello'),
      said('assistant', 'one', 'r1'),
      said('user', 'and this'),
      said('assistant', 'two'),
    )
    await panel.run(() => finish())
    await panel.settle()
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: hello',
      'assistant: one',
      'user: and this',
      'assistant: two',
    ])
    await panel.unmount()
  })

  it('stay behind when another agent is picked for a new chat', async () => {
    server.answer = holdReply
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    await panel.run((s) => s.steerMessage({ text: 'and this' }))
    const claude = panel.session().providers.find((p) => p.id === CLAUDE.id)
    await panel.run((s) => claude && s.handleSelectProvider(claude))
    expect(panel.session().messages).toEqual([])
    expect(panel.session().pendingSteers).toEqual([])
    await panel.unmount()
  })
})

describe('Try again after the connection was lost', () => {
  const brokenStream = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: {"type":"start","messageId":"r"}\n\n`,
            ),
          )
          controller.error(new TypeError('network error'))
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    )

  /** Sends a message and loses the connection before the reply. */
  async function loseConnection() {
    server.answer = brokenStream
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'book the table' }))
    expect(panel.session().chatError).toBeDefined()
    server.requests.length = 0
    const steers = () =>
      server.requests.filter((each) => each.endsWith('/steer'))
    return { panel, id: panel.session().conversationId, steers }
  }
  const refuse = () => ({
    status: 409,
    error: 'An agent turn is already running',
  })

  it('does not give a run that kept going the same message again', async () => {
    const { panel, id, steers } = await loseConnection()
    runIs(id, 'running', said('user', 'book the table'))
    server.follow = holdReply
    server.answer = refuse
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(server.turns).toHaveLength(1)
    expect(steers()).toEqual([])
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book the table',
      'assistant: working',
    ])
    await panel.unmount()
  })

  it('does not either once that run took a queued message', async () => {
    const { panel, id, steers } = await loseConnection()
    runIs(
      id,
      'running',
      said('user', 'book the table'),
      said('user', 'for two people'),
    )
    server.answer = refuse
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(server.turns).toHaveLength(1)
    expect(steers()).toEqual([])
    await panel.unmount()
  })

  it('hands the message to a run that never got it', async () => {
    const { panel, id, steers } = await loseConnection()
    runIs(id, 'running', said('user', 'something else'))
    server.answer = refuse
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(steers()).toHaveLength(1)
    await panel.unmount()
  })

  it('shows the reply when the run finished meanwhile', async () => {
    const { panel, id } = await loseConnection()
    runIs(
      id,
      'completed',
      said('user', 'book the table'),
      said('assistant', 'Booked'),
    )
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(server.turns).toHaveLength(1)
    expect(panel.session().chatError).toBeUndefined()
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book the table',
      'assistant: Booked',
    ])
    await panel.unmount()
  })

  it('shows the saved reply when the server restarted since', async () => {
    const { panel, id } = await loseConnection()
    savedConversation(
      { id, targetType: 'browseros' },
      'book the table',
      'Booked',
    )
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(server.turns).toHaveLength(1)
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book the table',
      'assistant: Booked',
    ])
    await panel.unmount()
  })

  it('sends a message again that never reached the server', async () => {
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'continue' }))
    const id = panel.session().conversationId
    const reply = panel.session().messages[1]
    if (!reply) throw new Error('no reply')
    // The same words had an answer before; this time nothing arrived.
    runIs(id, 'completed', said('user', 'continue'), reply)
    server.answer = brokenStream
    await panel.run((s) => s.sendMessage({ text: 'continue' }))
    server.answer = () => 'done'
    await panel.run((s) => s.retryLastTurn())
    expect(server.turns).toHaveLength(3)
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: continue',
      'assistant: ok',
      'user: continue',
      'assistant: done',
    ])
    await panel.unmount()
  })
})

describe('tabs attached to a message', () => {
  const tabs = [{ id: 42, windowId: 1, url: 'https://b.test/', title: 'B' }]

  it('do not come back when the same text is sent later without them', async () => {
    const panel = await mountSession()
    const action = createAITabAction({
      name: 'ask',
      message: 'summarize',
      tabs,
    } as never)
    await panel.run((s) => s.sendMessage({ text: 'summarize', action }))
    await panel.run((s) => s.sendMessage({ text: 'summarize' }))
    expect(server.turns[0]?.browserContext?.selectedTabs).toHaveLength(1)
    expect(server.turns[1]?.browserContext?.selectedTabs).toBeUndefined()

    const [first, , second] = panel.session().messages
    expect(first && panel.session().getActionForMessage(first)).toBeDefined()
    expect(
      second && panel.session().getActionForMessage(second),
    ).toBeUndefined()
    await panel.unmount()
  })
})

describe('a message with tabs sent again in a branch', () => {
  async function askWithTab() {
    const tabs = [{ id: 42, windowId: 1, url: 'https://b.test/', title: 'B' }]
    const panel = await mountSession()
    const action = createRooAction({ message: 'summarize', tabs } as never)
    await panel.run((s) => s.sendMessage({ text: 'summarize', action }))
    const [asked] = panel.session().messages
    if (!asked) throw new Error('nothing was sent')
    return { panel, asked }
  }

  it('keeps them on Replay', async () => {
    const { panel, asked } = await askWithTab()
    await panel.run((s) => s.replayTurn(asked))
    await panel.settle()
    expect(server.turns.map((turn) => turn.message)).toEqual([
      'summarize',
      'summarize',
    ])
    expect(server.turns[1]?.browserContext?.selectedTabs).toHaveLength(1)
    await panel.unmount()
  })

  it('keeps them on Edit and resend, and shows the new text', async () => {
    const { panel, asked } = await askWithTab()
    await panel.run((s) => s.editAndResend(asked, 'summarize in one line'))
    await panel.settle()
    expect(server.turns[1]?.message).toBe('summarize in one line')
    expect(server.turns[1]?.browserContext?.selectedTabs).toHaveLength(1)
    const [sent] = panel.session().messages
    expect(sent && panel.session().getActionForMessage(sent)).toMatchObject({
      message: 'summarize in one line',
      tabs: [{ id: 42 }],
    })
    await panel.unmount()
  })
})

describe('tabs attached to a message that failed', () => {
  it('go with it again on Try again', async () => {
    const tabs = [{ id: 42, windowId: 1, url: 'https://b.test/', title: 'B' }]
    server.answer = () => ({ status: 500, error: 'boom' })
    const panel = await mountSession()
    const action = createAITabAction({ name: 'ask', tabs } as never)
    await panel.run((s) => s.sendMessage({ text: 'summarize', action }))
    server.answer = () => 'ok'
    await panel.run((s) => s.retryLastTurn())
    expect(server.turns[1]?.browserContext?.selectedTabs).toHaveLength(1)
    await panel.unmount()
  })
})

describe('Try again', () => {
  it('tells the server the message is a retry', async () => {
    server.answer = () => ({ status: 500, error: 'boom' })
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    server.answer = () => 'ok'
    await panel.run((s) => s.retryLastTurn())
    expect(server.turns.map((turn) => turn.retry)).toEqual([undefined, true])
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: hello',
      'assistant: ok',
    ])
    await panel.unmount()
  })
  it('sends the message that failed, not one that was waiting', async () => {
    let fail = () => {}
    server.answer = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const send = (chunk: object) =>
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`),
              )
            send({ type: 'start', messageId: 'r' })
            fail = () => {
              send({ type: 'error', errorText: 'boom' })
              controller.close()
            }
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'book a table' }))
    await panel.run((s) => s.steerMessage({ text: 'for two people' }))
    runIs(
      panel.session().conversationId,
      'failed',
      said('user', 'book a table'),
      {
        ...said('user', 'for two people'),
        metadata: { undeliveredSteer: true },
      },
    )
    await panel.run(() => fail())
    await panel.settle()
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book a table',
      'user: for two people',
    ])

    server.answer = () => 'booked'
    await panel.run((s) => s.retryLastTurn())
    expect(server.turns.map((turn) => turn.message)).toEqual([
      'book a table',
      'book a table',
    ])
    // The order the server saves them in.
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: for two people',
      'user: book a table',
      'assistant: booked',
    ])
    await panel.unmount()
  })
})
