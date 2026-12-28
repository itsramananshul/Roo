/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { parseChatErrorEnvelope } from '@roo/shared/schemas/chat-error'
import type { UIMessage } from 'ai'
import { createElement } from 'react'
import { toast } from 'sonner'
import { createAITabAction, createRooAction } from '@/lib/chat-actions/types'
import {
  browserState,
  CLAUDE,
  connected,
  holdReply,
  leftHomeChats,
  leftPanelChats,
  mountSession,
  mountTree,
  OPENAI,
  resetServer,
  routeRunToPanel,
  savedConversation,
  server,
  shownTexts,
  storageTiming,
  triedSockets,
  unroutePanel,
} from './chat-session.test-harness'

// Loaded after the harness has installed the extension storage.
const { conversationPanelSelectionsStorage } = await import(
  '@/lib/browser/conversationPanelStorage'
)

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
  it('holds none of the few HTTP connections, sending or following', async () => {
    const socket = 'ws://127.0.0.1:1/stream-socket'
    const sending = await mountSession()
    await sending.run((s) => s.sendMessage({ text: 'hello' }))
    expect(triedSockets).toEqual([socket])
    await sending.unmount()

    await resetServer()
    server.follow = holdReply
    await routeRunToPanel({
      conversationId: '00000000-0000-4000-8000-0000000000f1',
      runId: 'run-1',
      status: 'running',
      messages: [said('user', 'job')],
      target: { type: 'browseros', providerId: OPENAI.id },
    })
    const following = await mountSession()
    await following.settle()
    expect(triedSockets).toEqual([socket])
    await following.unmount()
  })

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

  it('keeps the AI of its first turn when another tab picks another for new chats', async () => {
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    connected.defaultId = CLAUDE.id
    // Any render reads the new default, as a provider revision broadcast does.
    await panel.run((s) => s.setMemoryEnabled(false))
    expect(panel.session().selectedProvider?.id).toBe(OPENAI.id)
    await panel.run((s) => s.sendMessage({ text: 'again' }))
    expect(server.turns[1]).toMatchObject({
      conversationId: server.turns[0]?.conversationId,
      target: { type: 'browseros', providerId: OPENAI.id },
    })
    connected.defaultId = OPENAI.id
    await panel.unmount()
  })
})

describe('a side panel opened again', () => {
  const id = '00000000-0000-4000-8000-0000000000c1'

  it('shows the chat picked from history before it was closed', async () => {
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'old question',
      'old answer',
    )
    let panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(id)
    await panel.unmount()
    panel = await mountSession()
    await panel.settle()
    expect(panel.session().conversationId).toBe(id)
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: old question',
      'assistant: old answer',
    ])
    await panel.unmount()
  })

  it('shows a sent chat again after the server forgot its routing', async () => {
    let panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    const id = server.turns[0]?.conversationId ?? ''
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'hello',
      'ok',
    )
    server.runs.clear()
    await unroutePanel()
    await panel.unmount()
    panel = await mountSession()
    await panel.settle()
    expect(panel.session().conversationId).toBe(
      id as ReturnType<typeof crypto.randomUUID>,
    )
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: hello',
      'assistant: ok',
    ])
    await panel.unmount()
  })

  it('sends a message typed before the remembered chat is read into that chat', async () => {
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'old question',
      'old answer',
    )
    await conversationPanelSelectionsStorage.setValue({ 7: id })
    storageTiming.getMs = 150
    const panel = await mountSession()
    expect(panel.session().isRestoringConversation).toBe(false)
    expect(panel.session().sendMessage({ text: 'at once' })).toBe(true)
    await panel.settle(20)
    expect(server.turns).toHaveLength(0)
    storageTiming.getMs = 0
    await panel.settle(350)
    expect(server.turns).toHaveLength(1)
    expect(server.turns[0]).toMatchObject({
      conversationId: id,
      message: 'at once',
    })
    expect(panel.session().conversationId).toBe(id)
    await panel.unmount()
  })

  it('sends to the new chat when reading the remembered chat takes too long', async () => {
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'old question',
      'old answer',
    )
    await conversationPanelSelectionsStorage.setValue({ 7: id })
    storageTiming.getMs = 1_100
    const panel = await mountSession()
    expect(panel.session().isRestoringConversation).toBe(false)
    expect(panel.session().sendMessage({ text: 'still here' })).toBe(true)
    await panel.settle(900)
    storageTiming.getMs = 0
    await panel.settle(300)
    expect(server.turns).toHaveLength(1)
    expect(server.turns[0]).toMatchObject({
      conversationId: panel.session().conversationId,
      message: 'still here',
    })
    expect(panel.session().conversationId).not.toBe(id)
    await panel.unmount()
  }, 10_000)

  it('restores the remembered chat when its lookup is slower than the send limit', async () => {
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'old question',
      'old answer',
    )
    await conversationPanelSelectionsStorage.setValue({ 7: id })
    storageTiming.getMs = 1_100
    const panel = await mountSession()
    storageTiming.getMs = 0
    await panel.settle(1_400)
    expect(panel.session().conversationId).toBe(id)
    await panel.unmount()
  }, 10_000)

  it('keeps a message held for a remembered chat that cannot be opened', async () => {
    const gone = '00000000-0000-4000-8000-0000000000e1'
    await conversationPanelSelectionsStorage.setValue({ 7: gone })
    storageTiming.getMs = 150
    const panel = await mountSession()
    expect(panel.session().sendMessage({ text: 'kept here' })).toBe(true)
    storageTiming.getMs = 0
    await panel.settle(400)
    expect(server.turns).toHaveLength(1)
    expect(server.turns[0]).toMatchObject({
      conversationId: panel.session().conversationId,
      message: 'kept here',
    })
    expect(panel.session().conversationId).not.toBe(gone)
    await panel.unmount()
  }, 10_000)

  it('tries a live unsaved chat again when the server could not tell of it', async () => {
    const live = '00000000-0000-4000-8000-0000000000e2'
    await conversationPanelSelectionsStorage.setValue({ 7: live })
    runIs(live, 'running', said('user', 'hello'))
    server.follow = holdReply
    // The server has yet to resume the run after a restart.
    server.resuming.add(live)
    let panel = await mountSession()
    await panel.settle()
    expect(panel.session().conversationId).not.toBe(live)
    await panel.unmount()
    server.resuming.clear()
    panel = await mountSession()
    await panel.settle()
    expect(panel.session().conversationId).toBe(live)
    expect(shownTexts(panel.session().messages)).toContain('user: hello')
    await panel.unmount()
  })

  it('is blank again after the user starts a new chat', async () => {
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'old question',
      'old answer',
    )
    let panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(id)
    await panel.run((s) => s.resetConversation())
    await panel.unmount()
    panel = await mountSession()
    await panel.settle()
    expect(panel.session().conversationId).not.toBe(id)
    expect(panel.session().messages).toEqual([])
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

  it('ignores a provider model left on a row moved to a coding agent', async () => {
    savedConversation(
      {
        id,
        targetType: 'claude',
        agentId: CLAUDE.id,
        providerId: OPENAI.id,
        modelId: 'gpt-5.5',
      },
      'plan my trip',
      'Plan',
    )
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    expect(panel.session().selectedProvider?.id).toBe(CLAUDE.id)
    expect(panel.session().acpModelId).toBeUndefined()
    await panel.run((s) => s.sendMessage({ text: 'and the hotel?' }))
    expect(server.turns[0]?.target).toEqual({
      type: 'claude',
      agentId: CLAUDE.id,
    })
    expect(server.turns[0]?.modelId).toBeUndefined()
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

  it('replays the request a resume note stands for', async () => {
    const note = {
      id: `${id}-resume`,
      role: 'user' as const,
      metadata: { runResumed: true, request: 'check my orders' },
      parts: [
        {
          type: 'text' as const,
          text: '[Roo restarted while you were working]',
        },
      ],
    }
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'plan my trip',
    )
    const saved = server.saved.get(id) as { messages: UIMessage[] } | undefined
    saved?.messages.push(note as UIMessage)
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    const resumed = panel.session().messages.find((m) => m.id === note.id)
    if (!resumed) throw new Error('the resume note did not load')
    await panel.run((s) => s.replayTurn(resumed))
    await panel.settle()
    expect(server.turns.at(-1)?.message).toBe('check my orders')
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

describe('a running chat shown in two tabs', () => {
  const id = '00000000-0000-4000-8000-00000000000c'
  const discarded = () => server.requests.includes(`DELETE /chat/${id}`)

  async function twoPanels() {
    server.follow = () => holdReply()
    await routeRunToPanel({
      conversationId: id,
      runId: 'run-1',
      status: 'running',
      messages: [said('user', 'job')],
      target: { type: 'browseros', providerId: OPENAI.id },
    })
    const first = await mountSession()
    const second = await mountSession()
    await second.settle()
    expect(first.session().conversationId).toBe(id)
    expect(second.session().conversationId).toBe(id)
    return { first, second }
  }

  it('goes on when one of them starts a new conversation', async () => {
    const { first, second } = await twoPanels()
    await second.run((s) => s.resetConversation())
    expect(second.session().messages).toEqual([])
    expect(discarded()).toBe(false)
    expect(server.requests).toContain('DELETE /chat/panels/7')
    expect(first.session().conversationId).toBe(id)
    // The last tab that shows it still ends it.
    await first.run((s) => s.resetConversation())
    expect(discarded()).toBe(true)
    await first.unmount()
    await second.unmount()
  })

  it('goes on when another AI is picked in one of them', async () => {
    const { first, second } = await twoPanels()
    const claude = second.session().providers.find((p) => p.id === CLAUDE.id)
    await second.run((s) => claude && s.handleSelectProvider(claude))
    expect(second.session().messages).toEqual([])
    expect(discarded()).toBe(false)
    expect(server.requests).toContain('DELETE /chat/panels/7')
    await first.unmount()
    await second.unmount()
  })

  it('ends with a new conversation once the other panel is closed', async () => {
    const { first, second } = await twoPanels()
    await first.unmount()
    await second.run((s) => s.resetConversation())
    expect(discarded()).toBe(true)
    await second.unmount()
  })
})

describe('a chat on the home page', () => {
  const id = '00000000-0000-4000-8000-0000000000d1'
  const address = `/home/chat?conversationId=${id}`
  const panelAddress = globalThis.location
  const showAddress = (path: string) => {
    globalThis.location = new URL(
      `chrome://newtab/#${path}`,
    ) as unknown as Location
  }

  beforeEach(() => {
    savedConversation(
      { id, targetType: 'browseros', providerId: OPENAI.id },
      'question',
      'answer',
    )
    showAddress(address)
  })
  afterEach(() => {
    globalThis.location = panelAddress
  })

  it('says it is left when a new conversation starts', async () => {
    const page = await mountSession({ origin: 'newtab' }, address)
    await page.settle()
    expect(page.session().conversationId).toBe(id)
    expect(leftHomeChats).toEqual([])
    await page.run((s) => s.resetConversation())
    expect(leftHomeChats).toEqual([id])
    await page.unmount()
  })

  it('says it is left when the page shows something else, even while loading', async () => {
    server.delay = (request) =>
      request === `GET /conversations/${id}` ? 5_000 : 0
    const page = await mountSession({ origin: 'newtab' }, address)
    showAddress('/home')
    await page.unmount()
    expect(leftHomeChats).toContain(id)
  })

  it('says nothing while the address still names it, nor in the side panel', async () => {
    const page = await mountSession({ origin: 'newtab' }, address)
    await page.settle()
    await page.unmount()
    expect(leftHomeChats).toEqual([])

    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    expect(leftPanelChats).toEqual([])
    await panel.run((s) => s.resetConversation())
    await panel.unmount()
    expect(leftHomeChats).toEqual([])
    // The background must not open it in that tab again.
    expect(leftPanelChats).toEqual([{ tabId: 7, conversationId: id }])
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

  it('goes on with another agent of its kind, on the same model', async () => {
    savedConversation(
      {
        id,
        targetType: 'claude',
        agentId: 'deleted-agent',
        modelId: 'opus',
      },
      'fix the bug',
      'Fixed',
    )
    const view = await mountSession(undefined, `/?conversationId=${id}`)
    await view.settle()
    expect(view.session().selectedProvider?.id).toBe(CLAUDE.id)
    // The user is told that another agent answers from now on.
    expect(view.session().lostTarget).toBe('acp')
    await view.run((s) => s.sendMessage({ text: 'and the tests?' }))
    expect(server.turns[0]).toMatchObject({ target: toClaude, modelId: 'opus' })
    await view.unmount()
  })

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
    await panel.settle()
    // From the same tab as any message of this panel.
    const from = server.turns[0]?.browserContext?.activeTab
    expect(from?.id).toBeNumber()
    expect(server.steeredFrom[0]?.activeTab).toMatchObject({
      id: from?.id,
      url: from?.url,
    })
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
    const hello = said('user', 'hello')
    runIs(chat, 'running', hello)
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
      hello,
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

  it('go to the chat they were written in on Retry, not to the open one', async () => {
    /** Presses Retry in the newest notice. */
    const retry = () => {
      const notice = toast.getHistory().at(-1)
      const action = notice && 'action' in notice ? notice.action : undefined
      if (!action || typeof action !== 'object' || !('onClick' in action)) {
        throw new Error('no Retry')
      }
      action.onClick({} as never)
    }
    savedConversation({ id, targetType: 'browseros' }, 'old', 'answer')
    server.answer = holdReply
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    const chat = panel.session().conversationId
    const steers = () =>
      server.requests.filter((request) => request.endsWith('/steer'))
    server.steerStatus = 500
    await panel.run((s) => s.steerMessage({ text: 'and this' }))
    await panel.run((s) => s.openConversation(id))
    await panel.settle()

    server.steerStatus = 200
    await panel.run(retry)
    expect(steers()).toEqual(Array(2).fill(`POST /chat/${chat}/steer`))
    expect(server.steered).toEqual(['and this'])
    expect(panel.session().pendingSteers).toEqual([])

    // Its run is over: it is offered again, and sent once that chat is open.
    server.steerStatus = 409
    server.answer = () => 'ok'
    await panel.run(retry)
    expect(steers()).toHaveLength(3)
    expect(server.turns).toHaveLength(1)
    savedConversation({ id: chat, targetType: 'browseros' }, 'hello', 'hi')
    await panel.run((s) => s.openConversation(chat))
    await panel.settle()
    await panel.run(retry)
    expect(server.turns).toHaveLength(2)
    expect(server.turns[1]).toMatchObject({
      conversationId: chat,
      message: 'and this',
    })
    await panel.unmount()
  })

  it('stay on screen when they cannot be sent, until Retry', async () => {
    const { Toaster } = await import('@/components/ui/sonner')
    toast.dismiss()
    const notices = await mountTree(createElement(Toaster))
    const shown = () => document.body.textContent?.includes('and this')
    server.answer = holdReply
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'hello' }))
    server.steerStatus = 500
    await panel.run((s) => s.steerMessage({ text: 'and this' }))
    await panel.settle(200)
    expect(shown()).toBe(true)
    // Other notices close after four seconds.
    await panel.settle(4600)
    expect(shown()).toBe(true)

    server.steerStatus = 200
    const retry = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry',
    )
    await panel.run(() => retry?.click())
    await panel.settle(400)
    expect(server.steered).toEqual(['and this'])
    expect(shown()).toBe(false)
    await panel.unmount()
    await notices.unmount()
  }, 10_000)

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
  /** The message this panel sent, as the server has it. */
  const asked = () =>
    said('user', 'book the table', server.turns[0]?.messageId ?? 'none')
  const refuse = () => ({
    status: 409,
    error: 'An agent turn is already running',
  })

  it('does not give a run that kept going the same message again', async () => {
    const { panel, id, steers } = await loseConnection()
    runIs(id, 'running', asked())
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
    runIs(id, 'running', asked(), said('user', 'for two people'))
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

  it('shows that the goal of a failed run is worked on again', async () => {
    const { panel, id } = await loseConnection()
    server.goal = { text: 'book the table', status: 'paused' }
    await panel.run((s) => s.refreshGoal())
    expect(panel.session().goal?.status).toBe('paused')
    runIs(id, 'failed', asked())
    server.answer = () => {
      server.goal = { text: 'book the table', status: 'active' }
      return holdReply()
    }
    await panel.run((s) => void s.retryLastTurn())
    await panel.settle()
    expect(panel.session().goal?.status).toBe('active')
    await panel.unmount()
  })

  it('shows the reply when the run finished meanwhile', async () => {
    const { panel, id } = await loseConnection()
    runIs(id, 'completed', asked(), said('assistant', 'Booked'))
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
    const saved = server.saved.get(id) as { messages: UIMessage[] }
    saved.messages[0] = asked()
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

  it('sends it even if another view asked the same words in that run', async () => {
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'look for a table' }))
    const id = panel.session().conversationId
    const known = panel.session().messages
    server.answer = brokenStream
    await panel.run((s) => s.sendMessage({ text: 'continue' }))
    // The phone's "continue" ran; this one never got to the server.
    runIs(
      id,
      'completed',
      ...known,
      said('user', 'continue'),
      said('assistant', 'the old answer'),
    )
    server.answer = () => 'done'
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(server.turns.map((turn) => turn.message)).toEqual([
      'look for a table',
      'continue',
      'continue',
    ])
    expect(server.turns[2]?.messageId).toBe(server.turns[1]?.messageId ?? '')
    expect(shownTexts(panel.session().messages).slice(-2)).toEqual([
      'user: continue',
      'assistant: done',
    ])
    await panel.unmount()
  })

  it('hands it to a live run that only has the same words from elsewhere', async () => {
    const { panel, id, steers } = await loseConnection()
    runIs(id, 'running', said('user', 'book the table'))
    server.answer = refuse
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(steers()).toHaveLength(1)
    await panel.unmount()
  })

  it('does not queue it again while another panel is preparing the retry', async () => {
    const panel = await mountSession()
    server.answer = () => ({ status: 500, error: 'boom' })
    await panel.run((s) => s.sendMessage({ text: 'book the table' }))
    // The state comes only once that run is prepared: later than this panel
    // waits before it sends.
    server.delay = (request) => (request.endsWith('/state') ? 3_300 : 0)
    server.answer = () => {
      runIs(
        panel.session().conversationId,
        'running',
        said('user', 'book the table', server.turns[0]?.messageId),
      )
      return refuse()
    }
    await panel.run((s) => s.retryLastTurn())
    await panel.settle(3_500)
    expect(server.turns).toHaveLength(2)
    expect(server.steered).toEqual([])
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book the table',
    ])
    await panel.unmount()
  }, 15_000)

  it('hands over the message itself when a part of its reply is shown', async () => {
    server.answer = () =>
      new Response(
        [
          { type: 'start', messageId: 'r' },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'looking' },
          { type: 'error', errorText: 'boom' },
        ]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'book the table' }))
    // Another view's run is going that never saw this message.
    const other = said('user', 'something else')
    server.answer = () => {
      runIs(panel.session().conversationId, 'running', other)
      return refuse()
    }
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(server.steered).toEqual(['book the table'])
    await panel.unmount()
  })

  it('asks a joined run only for what the panel does not show yet', async () => {
    const { panel, id } = await loseConnection()
    runIs(
      id,
      'running',
      asked(),
      said('assistant', 'booked'),
      said('user', 'for two'),
    )
    Object.assign(server.runs.get(id) ?? {}, { replayFrom: 6 })
    const joined: Array<string | null> = []
    server.follow = (url) => {
      joined.push(url.searchParams.get('from'))
      return holdReply()
    }
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(joined).toEqual(['6'])
    await panel.unmount()
  })

  it('shows that it is working while the server does not answer', async () => {
    const { panel } = await loseConnection()
    server.delay = (request) => (request.startsWith('GET ') ? 60_000 : 0)
    server.answer = () => 'Booked'
    const started = Date.now()
    let retrying: Promise<void> | undefined
    await panel.run((s) => {
      retrying = s.retryLastTurn()
    })
    expect(panel.session().status).toBe('submitted')
    expect(panel.session().chatError).toBeUndefined()
    expect(shownTexts(panel.session().messages)).toContain(
      'user: book the table',
    )
    await panel.run(() => retrying)
    expect(Date.now() - started).toBeLessThan(4_000)
    expect(server.turns).toHaveLength(2)
    expect(panel.session().status).toBe('ready')
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: book the table',
      'assistant: Booked',
    ])
    await panel.unmount()
  }, 10_000)

  it('can be stopped while it waits, and offered again', async () => {
    const { panel } = await loseConnection()
    server.delay = (request) => (request.startsWith('GET ') ? 60_000 : 0)
    let retrying: Promise<void> | undefined
    await panel.run((s) => {
      retrying = s.retryLastTurn()
    })
    await panel.run((s) => s.stop())
    expect(panel.session().status).not.toBe('submitted')
    expect(panel.session().chatError).toBeDefined()
    await panel.run(() => retrying)
    expect(server.turns).toHaveLength(1)
    expect(shownTexts(panel.session().messages)).toContain(
      'user: book the table',
    )
    await panel.unmount()
  }, 10_000)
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
  it('shows an error when the chat cannot be read, and works after it', async () => {
    server.answer = () => ({ status: 500, error: 'boom' })
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'order it' }))
    const unreadable = {
      code: 'unknown',
      title: 'Couldn’t open this chat',
      message: 'Please try again.',
      retryable: true,
    }
    server.answer = () => Response.json({ error: unreadable }, { status: 503 })
    for (let times = 0; times < 2; times++) {
      await panel.run((s) => s.retryLastTurn())
      const message = panel.session().chatError?.message ?? ''
      expect(parseChatErrorEnvelope(message)).toMatchObject(unreadable)
      expect(shownTexts(panel.session().messages)).toEqual(['user: order it'])
    }
    server.answer = () => 'ordered'
    await panel.run((s) => s.retryLastTurn())
    expect(panel.session().chatError).toBeUndefined()
    expect(shownTexts(panel.session().messages)).toEqual([
      'user: order it',
      'assistant: ordered',
    ])
    expect(new Set(server.turns.map((turn) => turn.messageId)).size).toBe(1)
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
      said('user', 'book a table', server.turns[0]?.messageId),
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

    server.answer = () => {
      runIs(
        panel.session().conversationId,
        'completed',
        said('user', 'for two people'),
        said('user', 'book a table', server.turns[0]?.messageId),
        said('assistant', 'booked'),
      )
      return 'booked'
    }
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

  it('goes on from the partial reply and shows what the server saves', async () => {
    server.answer = () =>
      new Response(
        [
          { type: 'start', messageId: 'r' },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'looking' },
          { type: 'error', errorText: 'boom' },
        ]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'book' }))
    const id = panel.session().conversationId
    const messageId = server.turns[0]?.messageId
    const failed = [
      said('user', 'book', messageId),
      said('assistant', 'looking', 'r'),
    ]
    runIs(id, 'failed', ...failed)
    server.answer = holdReply
    await panel.run((s) => {
      void s.retryLastTurn()
    })
    await panel.settle()

    expect(server.turns[1]).toMatchObject({
      message: 'book',
      messageId,
      retry: true,
    })
    const flags = panel
      .session()
      .messages.map(
        (each) =>
          (each.metadata as { turnContinued?: boolean })?.turnContinued ??
          false,
      )
    expect(flags).toEqual([false, false, true, false])
    const texts = shownTexts(panel.session().messages)
    expect([texts[0], texts[1], texts[3]]).toEqual([
      'user: book',
      'assistant: looking',
      'assistant: working',
    ])
    await panel.unmount()
  })

  it('shows the transcript the server saved once the retry is over', async () => {
    server.answer = () => ({ status: 500, error: 'boom' })
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'book' }))
    const id = panel.session().conversationId
    const saved = [
      said('user', 'book', server.turns[0]?.messageId),
      said('assistant', 'looking'),
      { ...said('user', 'go on'), metadata: { turnContinued: true } },
      said('assistant', 'booked'),
    ]
    server.answer = () => {
      runIs(id, 'completed', ...saved)
      return 'booked'
    }
    await panel.run((s) => s.retryLastTurn())
    await panel.settle()
    expect(panel.session().messages).toEqual(saved)
    await panel.unmount()
  })
})

describe('an open chat deleted while another one is loading', () => {
  const open = '00000000-0000-4000-8000-0000000000a1'
  const other = '00000000-0000-4000-8000-0000000000a2'

  async function deleteWhileLoading() {
    savedConversation({ id: open, targetType: 'browseros' }, 'old', 'answer')
    const panel = await mountSession(undefined, `/?conversationId=${open}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(open)
    server.delay = (request) =>
      request === `GET /conversations/${other}` ? 150 : 0
    await panel.run((s) => s.openConversation(other))
    await panel.run((s) => s.leaveDeletedConversation(open))
    return panel
  }

  it('is not left on screen when that one cannot be loaded', async () => {
    const panel = await deleteWhileLoading()
    await panel.settle(250)
    expect(panel.session().conversationId).not.toBe(open)
    expect(panel.session().messages).toEqual([])
    await panel.unmount()
  })

  it('makes way for the other one when that loads', async () => {
    savedConversation({ id: other, targetType: 'browseros' }, 'new', 'one')
    const panel = await deleteWhileLoading()
    await panel.settle(250)
    expect(panel.session().conversationId).toBe(other)
    expect(panel.session().messages).toHaveLength(2)
    await panel.unmount()
  })
})

describe('a chat deleted while it is still opening', () => {
  const open = '00000000-0000-4000-8000-0000000000d1'
  const target = '00000000-0000-4000-8000-0000000000d2'

  it('is not shown after it was deleted while loading', async () => {
    savedConversation({ id: open, targetType: 'browseros' }, 'old', 'answer')
    const panel = await mountSession(undefined, `/?conversationId=${open}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(open)
    savedConversation({ id: target, targetType: 'browseros' }, 'new', 'one')
    server.delay = (request) =>
      request === `GET /conversations/${target}` ? 150 : 0
    await panel.run((s) => s.openConversation(target))
    await panel.run((s) => s.leaveDeletedConversation(target))
    await panel.settle(250)
    expect(panel.session().conversationId).not.toBe(target)
    expect(panel.session().messages).toEqual([])
    await panel.unmount()
  })

  it('also leaves the shown chat when both it and the opening chat are deleted', async () => {
    savedConversation({ id: open, targetType: 'browseros' }, 'old', 'answer')
    const panel = await mountSession(undefined, `/?conversationId=${open}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(open)
    savedConversation({ id: target, targetType: 'browseros' }, 'new', 'one')
    server.delay = (request) =>
      request === `GET /conversations/${target}` ? 150 : 0
    await panel.run((s) => s.openConversation(target))
    server.saved.delete(target)
    await panel.run((s) => s.leaveDeletedConversation(open))
    await panel.run((s) => s.leaveDeletedConversation(target))
    await panel.settle(250)
    expect(panel.session().conversationId).not.toBe(open)
    expect(panel.session().conversationId).not.toBe(target)
    expect(panel.session().messages).toEqual([])
    await panel.unmount()
  })
})

describe('a message sent while a run is streaming', () => {
  it('hands the connect-card text to the live run instead of showing an error', async () => {
    server.answer = holdReply
    const panel = await mountSession()
    await panel.run((s) => s.sendMessage({ text: 'start the goal' }))
    const id = panel.session().conversationId
    expect(panel.session().status).toBe('streaming')
    server.answer = () => ({
      status: 409,
      error: 'An agent turn is already running',
    })
    server.runs.set(id, {
      conversationId: id,
      runId: 'run-1',
      status: 'running',
      messages: [],
    })
    server.follow = holdReply
    await panel.run((s) =>
      s.sendMessage({
        text: "I've connected Gmail, continue with the task",
      }),
    )
    await panel.settle()
    expect(panel.session().status).not.toBe('error')
    expect(panel.session().chatError).toBeUndefined()
    expect(server.requests).toContain(`POST /chat/${id}/steer`)
    await panel.unmount()
  })
})

describe('opening a chat from history that cannot be loaded', () => {
  const open = '00000000-0000-4000-8000-0000000000b1'
  const other = '00000000-0000-4000-8000-0000000000b2'

  async function openFromHistory() {
    savedConversation({ id: open, targetType: 'browseros' }, 'old', 'answer')
    const panel = await mountSession(
      { origin: 'sidepanel' },
      `/?conversationId=${open}`,
    )
    await panel.settle()
    expect(panel.session().conversationId).toBe(open)
    for (const each of toast.getToasts()) toast.dismiss(each.id)
    return panel
  }

  const shownToasts = () =>
    toast
      .getToasts()
      .map((each) =>
        'title' in each && typeof each.title === 'string' ? each.title : '',
      )

  it('says so when it was deleted elsewhere', async () => {
    savedConversation({ id: other, targetType: 'browseros' }, 'one', 'two')
    const seen = await mountSession(
      { origin: 'sidepanel' },
      `/?conversationId=${other}`,
    )
    await seen.settle()
    await seen.unmount()
    server.saved.delete(other)
    const panel = await openFromHistory()
    await panel.run((s) => s.openConversation(other))
    await panel.settle()
    expect(shownToasts()).toContain('This conversation is no longer available.')
    await panel.unmount()
  })

  it('stays silent for a chat that was never saved', async () => {
    const never = '00000000-0000-4000-8000-0000000000b3'
    const panel = await openFromHistory()
    await panel.run((s) => s.openConversation(never))
    await panel.settle()
    expect(shownToasts()).not.toContain(
      'This conversation is no longer available.',
    )
    expect(panel.session().restoreError).toBeNull()
    await panel.unmount()
  })

  it('says so on a fresh page when a chat remembered earlier was deleted', async () => {
    const gone = '00000000-0000-4000-8000-0000000000b4'
    await chrome.storage.local.set({ 'roo.known_conversations': [gone] })
    const panel = await mountSession(
      { origin: 'sidepanel' },
      `/?conversationId=${gone}`,
    )
    await panel.settle()
    expect(shownToasts()).toContain('This conversation is no longer available.')
    await panel.unmount()
  })

  it('says so on the home page after the browser was started again', async () => {
    const gone = '00000000-0000-4000-8000-0000000000b5'
    await chrome.storage.local.set({ 'roo.known_conversations': [gone] })
    const page = await mountSession(
      { origin: 'newtab' },
      `/home/chat?conversationId=${gone}`,
    )
    await page.settle()
    expect(page.session().restoreError).toContain('no longer available')
    await page.unmount()
  })

  it('says so when the server fails to load it', async () => {
    savedConversation({ id: other, targetType: 'browseros' }, 'new', 'one')
    server.conversationErrors.set(other, 500)
    const panel = await openFromHistory()
    await panel.run((s) => s.openConversation(other))
    await panel.settle()
    expect(shownToasts()).toContain(
      'Couldn’t open this conversation. Please try again.',
    )
    await panel.unmount()
  })
})

describe('a chat deleted in another view', () => {
  const id = '00000000-0000-4000-8000-0000000000c1'

  it('leaves the panel that still shows it', async () => {
    savedConversation({ id, targetType: 'browseros' }, 'old', 'answer')
    const panel = await mountSession(undefined, `/?conversationId=${id}`)
    await panel.settle()
    expect(panel.session().conversationId).toBe(id)
    const { useDeleteServerConversation } = await import(
      '@/modules/conversations/conversations.hooks'
    )
    let remove: ((conversationId: string) => void) | undefined
    function Deleter() {
      remove = useDeleteServerConversation().mutate
      return null
    }
    const other = await mountTree(createElement(Deleter))
    await other.run(() => remove?.(id))
    await panel.settle()
    expect(server.saved.has(id)).toBe(false)
    expect(panel.session().conversationId).not.toBe(id)
    expect(panel.session().messages).toEqual([])
    await other.unmount()
    await panel.unmount()
  })
})

describe('an incognito chat', () => {
  it('sends what was said before along, without the message itself', async () => {
    browserState.incognito = true
    const panel = await mountSession()
    await panel.settle()
    const before = () =>
      (
        server.turns.at(-1) as {
          previousConversation?: { id: string; content: string }[]
        }
      ).previousConversation?.map(({ id, content }): (string | undefined)[] => [
        id,
        content,
      ])
    await panel.run((s) => s.sendMessage({ text: 'first' }))
    expect(before()).toBeUndefined()
    const [asked, answer] = panel.session().messages
    server.answer = () => ({ status: 500, error: 'boom' })
    await panel.run((s) => s.sendMessage({ text: 'second' }))
    const earlier = [
      [asked?.id, 'first'],
      [answer?.id, 'ok'],
    ]
    expect(before()).toEqual(earlier)
    // The server finds the message in there.
    await panel.run((s) => s.retryLastTurn())
    expect(before()).toEqual([
      ...earlier,
      [server.turns[1]?.messageId, 'second'],
    ])
    await panel.unmount()
  })
})
