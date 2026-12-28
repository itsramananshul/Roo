/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which tabs a chat may work in over several messages, through the real
 * ChatService, ConversationRuns and BrowserMcpModule. Fake: the browser and
 * the agent, which calls the tools of its lease as the test says.
 */

import { describe, expect, it, mock } from 'bun:test'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import { createUIMessageStream, type UIMessage } from 'ai'
import { ChatService } from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'
import type { AcpAgentStreamInput } from '../../../src/lib/agents/acp/acp-agent-runtime'

const AGENT_ID = '4a815af8-7555-4d65-b789-3be98f567a2d'

type Call = (tool: string, args: Record<string, unknown>) => Promise<string>
/** `prompt`: what the agent was given for this turn. */
type Work = (call: Call, prompt: string) => Promise<void>
type Tools = Record<
  string,
  {
    handler: (
      args: Record<string, unknown>,
    ) => Promise<{ content: { text?: string }[] }>
  }
>

function setup() {
  const browser = createMultiAgentBrowser()
  // Auto and Manual first read from its history what a page shows.
  const { pages } = browser.session
  const getSession = pages.getSession.bind(pages)
  pages.getSession = async (pageId, options) => {
    const page = await getSession(pageId, options)
    const url = browser.tabs.get(pageId)?.url
    page.session.Page.getNavigationHistory = async () =>
      ({ currentIndex: 0, entries: [{ id: 1, url }] }) as never
    return page
  }
  const runs = new ConversationRuns()
  const browserMcp = new BrowserMcpModule({
    version: 'test',
    browserSession: browser.session,
    conversationRuns: runs,
    tabGroups: { addCreatedPages: () => {} },
  })
  /** What the agent does in the next turn of each chat. */
  const work = new Map<string, Work>()
  const runtime = {
    async stream(input: AcpAgentStreamInput) {
      const server = browserMcp.createMcpServer({
        leaseToken: input.browserToolLeaseToken,
      }) as unknown as { _registeredTools: Tools }
      const call: Call = async (tool, args) => {
        const result = await server._registeredTools[tool]?.handler(args)
        return (result?.content ?? []).map((part) => part.text ?? '').join('\n')
      }
      const messageId = crypto.randomUUID()
      return createUIMessageStream<UIMessage>({
        originalMessages: input.messages,
        generateId: () => messageId,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageId })
          const prompt = (input.messages.at(-1)?.parts ?? [])
            .map((part) => (part.type === 'text' ? part.text : ''))
            .join('')
          await work.get(input.conversationId)?.(call, prompt)
          writer.write({ type: 'text-start', id: 't' })
          writer.write({ type: 'text-delta', id: 't', delta: 'Done.' })
          writer.write({ type: 'text-end', id: 't' })
          writer.write({ type: 'finish', finishReason: 'stop' })
        },
        onFinish: async ({ messages, isAborted }) => {
          await input.onFinish?.({ messages, isAborted })
        },
      })
    },
    async warm() {},
    close: mock(async () => true),
    endAfterStop: mock(() => {}),
  }
  const service = new ChatService({
    sessionStore: { get: () => undefined, count: () => 0 } as never,
    browser: {
      session: browser.session,
      resolveTabIds: (ids: number[]) =>
        browser.session.pages.resolveTabIds(ids),
      listPages: () => browser.session.pages.list(),
    } as never,
    browserMcp,
    serverPort: 9100,
    acpAgentStore: {
      get: mock(async () => ({
        id: AGENT_ID,
        name: 'Claude Code',
        type: 'claude' as const,
        workingDirectory: '/agent',
        createdAt: 1,
        updatedAt: 1,
      })),
    },
    acpRuntime: runtime as never,
    conversationStore: {
      get: mock(async () => null),
      getAccessMode: mock(async () => undefined),
      save: mock(async () => ({}) as never),
    } as never,
    runStates: {
      get: async () => undefined,
      begin: async () => {},
      updateProgress: async () => {},
      finish: async () => {},
      delete: async () => {},
    } as never,
    conversationRuns: runs,
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })

  const tabOf = (id: number) => {
    const tab = browser.tabs.get(id)
    if (!tab) throw new Error(`no page ${id}`)
    return { id: tab.tabId, url: tab.url, title: tab.title }
  }
  /** Types a message while the chat works, in a tab or on the phone. */
  const typeDuring = (chat: string, message: string, page?: number) => {
    const from = page !== undefined && { windowId: 1, activeTab: tabOf(page) }
    runs.enqueueSteer(chat, message, undefined, from || undefined)
  }

  /** Sends a message from a tab; resolves with what the tool calls said. */
  const send = async (
    chat: string,
    page: number | undefined,
    accessMode: ChatAccessMode,
    todo: Work = async () => {},
    attached: number[] = [],
  ) => {
    work.set(chat, todo)
    const response = await service.processMessage(
      {
        target: { type: 'claude', agentId: AGENT_ID },
        conversationId: chat,
        message: 'Go on.',
        persist: false,
        memoryEnabled: false,
        mode: 'agent',
        origin: 'sidepanel',
        isScheduledTask: false,
        accessMode,
        browserContext: {
          windowId: 1,
          ...(page !== undefined && { activeTab: tabOf(page) }),
          ...(attached.length > 0 && { selectedTabs: attached.map(tabOf) }),
        },
      } as never,
      new AbortController().signal,
    )
    await response.text()
  }
  /** Has the agent click on a page in a message sent from another one. */
  const clickOn = async (
    chat: string,
    target: number,
    from: number | undefined,
    accessMode: ChatAccessMode = 'auto',
  ) => {
    let said = ''
    await send(chat, from, accessMode, async (call) => {
      said = await call('act', { page: target, kind: 'click', ref: 'e1' })
    })
    return said
  }
  return { browser, send, clickOn, typeDuring }
}

const CLICKED = 'ok (click)'
const REFUSED = "is the user's own tab"

describe('a tab the user handed to a chat', () => {
  for (const mode of ['auto', 'manual'] as const) {
    it(`stays usable when the next message comes from elsewhere, in ${mode}`, async () => {
      const { browser, send, clickOn } = setup()
      const form = browser.openUserTab('https://form.example/')
      const attached = browser.openUserTab('https://attached.example/')
      const other = browser.openUserTab('https://other.example/')
      await send('chat', form, mode, async () => {}, [attached])
      expect(await clickOn('chat', form, other, mode)).toContain(CLICKED)
      expect(await clickOn('chat', attached, other, mode)).toContain(CLICKED)
      // From the phone: no tab at all.
      expect(await clickOn('chat', form, undefined, mode)).toContain(CLICKED)
    })
  }

  it('gives the chat no other tab, and no other chat that tab', async () => {
    const { browser, send, clickOn } = setup()
    const form = browser.openUserTab('https://form.example/')
    const other = browser.openUserTab('https://other.example/')
    const never = browser.openUserTab('https://never.example/')
    await send('chat', form, 'auto')
    expect(await clickOn('chat', never, other)).toContain(REFUSED)
    expect(await clickOn('second', form, never)).toContain(REFUSED)
  })

  it('goes to the chat the user hands it to next', async () => {
    const { browser, send, clickOn } = setup()
    const form = browser.openUserTab('https://form.example/')
    const other = browser.openUserTab('https://other.example/')
    expect(await clickOn('chat', form, form)).toContain(CLICKED)
    await send('second', form, 'auto')
    expect(await clickOn('chat', form, other)).toContain(REFUSED)
    expect(await clickOn('second', form, other)).toContain(CLICKED)
  })

  it('is private again after the message when it is a private tab', async () => {
    const { browser, send, clickOn } = setup()
    const hidden = browser.openUserTab('https://private.example/')
    const other = browser.openUserTab('https://other.example/')
    Object.assign(browser.tabs.get(hidden) as object, {
      isPrivate: true,
      windowId: 9,
    })
    await send('chat', hidden, 'auto')
    const said = await clickOn('chat', hidden, other)
    expect(said).not.toContain(CLICKED)
    expect(said).toContain(`${hidden}`)
  })
})

describe('a message typed while Claude Code works', () => {
  /** The first turn does `first`; what each turn was told and could do. */
  async function run(
    typed: { message: string; page?: number }[],
    s: ReturnType<typeof setup>,
    started: number,
    mode: ChatAccessMode = 'auto',
  ) {
    const turns: { prompt: string; active: string; clicks: string[] }[] = []
    await s.send('chat', started, mode, async (call, prompt) => {
      const active = await call('tabs', { action: 'active' })
      const clicks: string[] = []
      for (const page of s.browser.tabs.keys()) {
        clicks.push(await call('act', { page, kind: 'click', ref: 'e1' }))
      }
      turns.push({ prompt, active, clicks })
      if (turns.length > 1) return
      for (const { message, page } of typed) {
        s.typeDuring('chat', message, page)
      }
    })
    return turns
  }

  for (const mode of ['auto', 'manual'] as const) {
    it(`brings the tab it was typed in, in ${mode}`, async () => {
      const s = setup()
      const first = s.browser.openUserTab('https://first.example/')
      const second = s.browser.openUserTab('https://second.example/')
      s.browser.openUserTab('https://never.example/')
      const typed = [{ message: 'Do it on this page.', page: second }]
      const [before, after] = await run(typed, s, first, mode)

      expect(before?.active).toContain('first.example')
      expect(before?.clicks[1]).toContain(REFUSED)
      expect(after?.prompt).toMatch(
        /The user sent this message from Tab \d+ .*second\.example.*\n\nDo it on this page\./,
      )
      expect(after?.prompt).toMatch(/\*\*Active Tab:\*\* .*second\.example/)
      expect(after?.active).toContain('second.example')
      expect(after?.clicks[0]).toContain(CLICKED)
      expect(after?.clicks[1]).toContain(CLICKED)
      expect(after?.clicks[2]).toContain(REFUSED)
      // And it stays handed over, like the tab of any other message.
      expect(await s.clickOn('chat', second, first, mode)).toContain(CLICKED)
    })
  }

  it('says of several messages where each came from', async () => {
    const s = setup()
    const first = s.browser.openUserTab('https://first.example/')
    const second = s.browser.openUserTab('https://second.example/')
    const third = s.browser.openUserTab('https://third.example/')
    const typed = [
      { message: 'Take this.', page: second },
      { message: 'And this.', page: third },
      { message: 'Thanks.' },
    ]
    const [, after] = await run(typed, s, first)
    expect(after?.prompt).toMatch(
      /second\.example.*\n\nTake this\.\n\n.*third\.example.*\n\nAnd this\.\n\nThanks\./,
    )
    expect(after?.active).toContain('third.example')
    for (const click of after?.clicks ?? []) expect(click).toContain(CLICKED)
  })

  it('leaves the tab as it is when it comes from the phone', async () => {
    const s = setup()
    const first = s.browser.openUserTab('https://first.example/')
    s.browser.openUserTab('https://second.example/')
    const [, after] = await run([{ message: 'Go on.' }], s, first)
    expect(after?.prompt).not.toContain('The user sent this message from')
    expect(after?.active).toContain('first.example')
    expect(after?.clicks[1]).toContain(REFUSED)
  })
})
