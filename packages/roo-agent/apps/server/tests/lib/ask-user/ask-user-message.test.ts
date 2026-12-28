/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The user writes in the chat while a page is theirs for a sign-in. Their
 * words reach the agent in a new turn, the page stays theirs and the card
 * open, and "done" gives the tab back as the button does. The run, the broker
 * and the tools are the real ones; only the browser and the agent are fakes.
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { handoffBlocksCall } from '@roo/browser-mcp/tools/challenge-handoff'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import {
  createAskUserToolFactory,
  createAskUserWaitToolFactory,
  heldTakeoverNote,
} from '../../../src/lib/ask-user/ask-user-tool'

const CHAT = 'conv-1'
const PAGE = 3
const TAB = 43
const auto = { id: `conversation:${CHAT}`, label: 'run' }

const textOf = (result: ToolResult) =>
  result.content.map((item) => (item.type === 'text' ? item.text : '')).join()

async function signIn() {
  const info = { pageId: PAGE, tabId: TAB, url: 'https://login.example/' }
  const session = {
    protocol: {},
    pages: {
      activate: async () => info,
      refresh: async () => info,
      getInfo: () => info,
      list: async () => [info],
      getSession: async () => {
        throw new Error('not needed')
      },
    },
  } as unknown as BrowserSession
  const broker = new AskUserBroker()
  const cards = new Set<string>()
  broker.subscribe((open) => {
    for (const { id } of open) cards.add(id)
  })
  const runs = new ConversationRuns({ askUser: broker })
  let turn = new AbortController()
  await runs.start({
    conversationId: CHAT,
    messages: [],
    createStream: (_signal, _runId, _update, steer) => {
      steer.onInterrupt(() => {
        // As the real one: calls of the turn hear of it before it returns.
        turn.abort()
        return true
      })
      return new ReadableStream<UIMessageChunk>()
    },
  })
  const scope = { conversationId: CHAT, getBrowserContext: () => undefined }
  const options = { broker, snapshotPage: async () => '' }
  const ask = createAskUserToolFactory(options)(scope)
  const wait = createAskUserWaitToolFactory(options)(scope)
  const call = async (tool: typeof ask, args: object) =>
    textOf(
      await executeTool(
        tool,
        args as never,
        {
          session,
          caller: auto,
          signal: turn.signal,
        } as never,
      ),
    )
  const askToSignIn = () =>
    call(ask, { kind: 'takeover', question: 'Please sign in.', page: PAGE })

  const first = askToSignIn().catch((error: Error) => error.name)
  while (broker.list().length === 0) await Bun.sleep(1)
  const [{ id }] = broker.list()
  return {
    session,
    broker,
    cards,
    runs,
    first,
    id,
    askToSignIn,
    wait: (outcome?: string) =>
      call(wait as never, { id, ...(outcome && { outcome }) }),
    /** What POST /chat/:id/steer does, then the start of the next turn. */
    write: (message: string) => {
      runs.enqueueSteer(CHAT, message)
      const interrupted =
        runs.isAwaitingWords(CHAT) && runs.interruptTurn(CHAT) === 'interrupted'
      if (interrupted) {
        turn = new AbortController()
        expect(runs.takeTurnSteers(CHAT)).toEqual([message])
      }
      return interrupted
    },
    isLocked: () => handoffBlocksCall(session, 'act', { page: PAGE }) !== null,
  }
}

describe('a message written during a sign-in', () => {
  it('"one moment" leaves the page with the user, on the same card', async () => {
    const chat = await signIn()
    expect(chat.write('one moment')).toBe(true)
    await chat.first
    expect(chat.broker.list().map(({ id }) => id)).toEqual([chat.id])
    expect(chat.isLocked()).toBe(true)
    const note = heldTakeoverNote(chat.broker, CHAT)
    expect(note).toContain(`ask_user_wait with id "${chat.id}"`)
    expect(note).toContain('do not ask again')

    // The agent reads the next message itself while nothing waits for one.
    expect(chat.write('almost')).toBe(false)

    const waiting = chat.wait()
    await Bun.sleep(5)
    expect(heldTakeoverNote(chat.broker, CHAT)).toBeUndefined()
    chat.broker.answer(chat.id, { done: true })
    expect(await waiting).toContain(`Page ${PAGE} is yours again`)
    expect(chat.isLocked()).toBe(false)
    expect(chat.cards.size).toBe(1)
  })

  it('"done" gives the tab back in Auto and Manual, as the button does', async () => {
    const chat = await signIn()
    chat.write('done')
    const text = await chat.wait('done')
    expect(text).toContain(`Page ${PAGE} is yours again`)
    expect(chat.isLocked()).toBe(false)
    expect(tabOwnershipOf(chat.session).checkDrive(TAB, auto).ok).toBe(true)
    expect(chat.broker.list()).toEqual([])
    expect(chat.cards.size).toBe(1)
  })

  it('"I won\'t" ends it without a tab', async () => {
    const chat = await signIn()
    chat.write('no, use the other site')
    expect(await chat.wait('declined')).toContain('try another way')
    expect(chat.isLocked()).toBe(false)
    expect(chat.broker.list()).toEqual([])
  })

  it('lets an agent that asks again wait on the open card', async () => {
    const chat = await signIn()
    chat.write('one moment')
    const again = chat.askToSignIn()
    await Bun.sleep(5)
    expect(chat.cards.size).toBe(1)
    chat.broker.answer(chat.id, { done: true })
    expect(await again).toContain(`Page ${PAGE} is yours again`)
  })

  it('is not made up: without one the agent cannot answer for the user', async () => {
    const chat = await signIn()
    expect(await chat.wait('done')).toContain('written nothing')
    expect(chat.isLocked()).toBe(true)
    chat.write('one moment')
    const waiting = chat.wait()
    expect(await chat.wait('done')).toContain('written nothing')
    chat.broker.answer(chat.id, { declined: true })
    await waiting
  })

  it('still closes the card when the run ends', async () => {
    const chat = await signIn()
    chat.write('one moment')
    await chat.runs.stop(CHAT)
    expect(chat.broker.list()).toEqual([])
    expect(chat.isLocked()).toBe(false)
  })
})
