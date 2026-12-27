/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What the side panel's composer sends and keeps. The real Chat screen runs
 * over the real session; only its child views are stand-ins, and the composer
 * stand-in hands the test the props a user would act through.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import {
  connected,
  holdReply,
  mountTree,
  resetServer,
  server,
  updateTab,
} from '@/modules/chat/chat-session.test-harness'

type ChatFooterProps = Parameters<
  typeof import('./ChatFooter')['ChatFooter']
>[0]
let footer: ChatFooterProps

const nothing = () => null
mock.module('./ChatFooter', () => ({
  ChatFooter: (props: ChatFooterProps) => {
    footer = props
    return null
  },
}))
mock.module('./ChatMessages', () => ({ ChatMessages: nothing }))
mock.module('./ChatEmptyState', () => ({ ChatEmptyState: nothing }))
mock.module('./AskUserCard', () => ({ AskUserCards: nothing }))
mock.module('./SteerQueueCard', () => ({ SteerQueueCard: nothing }))
mock.module('./GoalBanner', () => ({ GoalBanner: nothing }))
mock.module('@/modules/jtbd-popup/jtbd-popup.hooks', () => ({
  useJtbdPopup: () => ({
    popupVisible: false,
    showDontShowAgain: false,
    recordMessageSent: () => {},
    triggerIfEligible: () => {},
    onTakeSurvey: () => {},
    onDismiss: () => {},
  }),
}))

const { createElement, useState } = await import('react')
const { Chat } = await import('./Chat')
const { ChatSessionProvider, useChatSessionContext } = await import(
  '@/modules/chat/chat-session-context'
)
const { chatDictations } = await import('@/lib/voice/dictations')

let showScreen: (screen: 'chat' | 'history') => void
let newConversation: () => void
function Panel() {
  newConversation = useChatSessionContext().resetConversation
  const [screen, setScreen] = useState<'chat' | 'history'>('chat')
  showScreen = setScreen
  return screen === 'chat' ? createElement(Chat) : null
}
const mountPanel = () =>
  mountTree(createElement(ChatSessionProvider, null, createElement(Panel)))

const submit = () =>
  footer.onSubmit({ preventDefault() {} } as unknown as React.FormEvent)
const TAB = { id: 42, title: 'B', url: 'https://b.test/' } as chrome.tabs.Tab

let panel: Awaited<ReturnType<typeof mountPanel>>
beforeEach(async () => {
  await resetServer()
  panel = await mountPanel()
})
afterEach(() => panel.unmount())

describe('the side panel composer', () => {
  it('sends the draft once and clears it', async () => {
    await panel.run(() => footer.onInputChange('hello'))
    await panel.run(submit)
    expect(server.turns.map((turn) => turn.message)).toEqual(['hello'])
    expect(footer.input).toBe('')
  })

  it('does not attach a picture pasted in one chat to another chat', async () => {
    const firstChat = footer.chatId
    const addFiles = footer.onAddFiles
    await panel.run(() => newConversation())
    expect(footer.chatId).not.toBe(firstChat)
    const picture = new File(['png'], 'image.png', { type: 'image/png' })
    await panel.run(async () => {
      await addFiles?.([picture])
    })
    expect(footer.attachments).toHaveLength(0)
  })

  it('keeps attached tabs when the message joins a working agent', async () => {
    server.answer = holdReply
    await panel.run(() => footer.onInputChange('hello'))
    await panel.run(submit)
    expect(footer.status).toBe('streaming')

    await panel.run(() => footer.onToggleTab(TAB))
    await panel.run(() => footer.onInputChange('also this'))
    await panel.run(submit)
    expect(server.requests.some((each) => each.endsWith('/steer'))).toBe(true)
    // The message joined the run as text only, so the tab is still unsent.
    expect(footer.attachedTabs.map((tab) => tab.id)).toEqual([42])
  })

  it('sends a goal once when Enter is pressed twice', async () => {
    await panel.run(() => footer.onInputChange('/goal export invoices'))
    await panel.run(() => {
      submit()
      submit()
    })
    expect(server.turns.map((turn) => turn.message)).toEqual([
      'export invoices',
    ])
  })

  describe('while a goal is being saved', () => {
    beforeEach(() => {
      server.delay = (request) =>
        request.startsWith('POST') && request.endsWith('/goal') ? 150 : 0
    })
    const sent = () => server.turns.map((turn) => turn.message)

    it('sends another message', async () => {
      await panel.run(() => footer.onInputChange('/goal export invoices'))
      await panel.run(submit)
      await panel.run(() => footer.onInputChange('what is the weather'))
      await panel.run(submit)
      expect(sent()).toEqual(['what is the weather'])
      await panel.settle(200)
      expect(sent()).toEqual(['what is the weather', 'export invoices'])
      expect(footer.input).toBe('')
    })

    it('hands the goal to an agent that began on another message', async () => {
      server.answer = (turn) => {
        if (turn.message === 'export invoices')
          return { status: 409, error: 'An agent turn is already running' }
        server.runs.set(turn.conversationId, {
          conversationId: turn.conversationId,
          runId: 'run-1',
          status: 'running',
          messages: [],
        })
        return holdReply()
      }
      server.follow = holdReply
      await panel.run(() => footer.onInputChange('/goal export invoices'))
      await panel.run(submit)
      await panel.run(() => footer.onInputChange('what is the weather'))
      await panel.run(submit)
      await panel.settle(200)
      const steers = server.requests.filter((each) => each.endsWith('/steer'))
      expect(steers).toHaveLength(1)
    })

    it('keeps what is typed meanwhile', async () => {
      await panel.run(() => footer.onInputChange('/goal export invoices'))
      await panel.run(submit)
      await panel.run(() => footer.onToggleTab(TAB))
      await panel.run(() => footer.onInputChange('what is'))
      await panel.settle(200)
      expect(sent()).toEqual(['export invoices'])
      expect(footer.input).toBe('what is')
      expect(footer.attachedTabs.map((tab) => tab.id)).toEqual([42])
    })

    it('does not bring the sent goal back after the history', async () => {
      await panel.run(() => footer.onInputChange('/goal export invoices'))
      await panel.run(submit)
      await panel.run(() => showScreen('history'))
      await panel.settle(200)
      await panel.run(() => showScreen('chat'))
      expect(footer.input).toBe('')
      await panel.run(submit)
      expect(sent()).toEqual(['export invoices'])
    })
  })

  it('keeps a saved goal and its attached tabs when the send is refused', async () => {
    const { providers, agents } = connected
    server.delay = (request) =>
      request.startsWith('POST') && request.endsWith('/goal') ? 150 : 0
    try {
      expect(footer.attachedTabs.map((tab) => tab.id)).toEqual([7])
      await panel.run(() => footer.onInputChange('/goal export invoices'))
      await panel.run(submit)
      connected.providers = []
      connected.agents = []
      await panel.run(() => footer.onToggleMemory())
      await panel.settle(200)
      expect(server.turns).toEqual([])
      expect(footer.input).toBe('/goal export invoices')
      expect(footer.attachedTabs.map((tab) => tab.id)).toEqual([7])
    } finally {
      Object.assign(connected, { providers, agents })
    }
  })

  it('keeps the draft and sends nothing when the goal could not be saved', async () => {
    server.goalStatus = 500
    const draft = `/goal ${'x'.repeat(4001)}`
    await panel.run(() => footer.onInputChange(draft))
    await panel.run(submit)
    expect(server.turns).toEqual([])
    expect(footer.input).toBe(draft)
  })

  it('keeps the draft when a goal for a working agent could not be saved', async () => {
    server.answer = holdReply
    await panel.run(() => footer.onInputChange('hello'))
    await panel.run(submit)
    expect(footer.status).toBe('streaming')
    server.goalStatus = 500
    await panel.run(() => footer.onInputChange('/goal export invoices'))
    await panel.run(submit)
    expect(server.steered).toEqual([])
    expect(footer.input).toBe('/goal export invoices')
  })

  it('keeps a goal that nothing can run', async () => {
    const { providers, agents } = connected
    connected.providers = []
    connected.agents = []
    try {
      await panel.unmount()
      panel = await mountPanel()
      await panel.run(() => footer.onInputChange('/goal export invoices'))
      await panel.run(submit)
      expect(server.turns).toEqual([])
      expect(footer.input).toBe('/goal export invoices')
      expect(footer.attachedTabs).toHaveLength(1)
    } finally {
      Object.assign(connected, { providers, agents })
    }
  })

  it('offers Try again below a turn that was stopped', async () => {
    const button = () =>
      [...document.querySelectorAll('button')].find(
        (each) => each.textContent === 'Try again',
      )
    server.answer = holdReply
    await panel.run(() => footer.onInputChange('hello'))
    await panel.run(submit)
    expect(button()).toBeUndefined()
    server.stop = (conversationId) => {
      const id = server.turns[0]?.messageId
      const parts = [{ type: 'text', text: 'hello' }]
      server.runs.set(conversationId, {
        conversationId,
        runId: 'r1',
        status: 'aborted',
        messages: [{ id, role: 'user', parts }],
      })
    }
    await panel.run(() => footer.onStop())
    expect(button()).toBeDefined()

    await panel.run(() => {
      button()?.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(server.turns.map((turn) => turn.retry)).toEqual([undefined, true])
    expect(button()).toBeUndefined()
  })

  it('keeps the draft while the user looks at the history', async () => {
    await panel.run(() => footer.onInputChange('half a thought'))
    await panel.run(() => footer.onToggleTab(TAB))
    await panel.run(() => showScreen('history'))
    await panel.run(() => showScreen('chat'))
    expect(footer.input).toBe('half a thought')
    expect(footer.attachedTabs.map((tab) => tab.id)).toContain(42)

    // Sent is sent: it does not come back.
    await panel.run(submit)
    await panel.run(() => showScreen('history'))
    await panel.run(() => showScreen('chat'))
    expect(footer.input).toBe('')
  })

  it('tells dictations when their chat is left, not when it is hidden', async () => {
    const opened = spyOn(chatDictations, 'chatOpened')
    const first = footer.chatId
    await panel.run(() => showScreen('history'))
    await panel.run(() => showScreen('chat'))
    expect(footer.chatId).toBe(first)
    expect(opened).not.toHaveBeenCalled()

    await panel.run(() => newConversation())
    expect(footer.chatId).not.toBe(first)
    expect(opened.mock.calls).toEqual([[footer.chatId]])

    await panel.unmount()
    expect(opened).toHaveBeenLastCalledWith(null)
    opened.mockRestore()
    panel = await mountPanel()
  })
})

describe('the attached tab when it moves to another page', () => {
  it('shows the new name and address', async () => {
    const before = footer.attachedTabs
    expect(before.map((tab) => tab.id)).toEqual([7])
    await panel.run(() =>
      updateTab(7, { title: 'Page beta', url: 'https://b.test/beta' }, {
        id: 7,
        windowId: 1,
        title: 'Page beta',
        url: 'https://b.test/beta',
      } as chrome.tabs.Tab),
    )
    expect(footer.attachedTabs.map((tab) => [tab.title, tab.url])).toEqual([
      ['Page beta', 'https://b.test/beta'],
    ])
  })

  it('ignores updates of tabs that are not attached', async () => {
    const before = footer.attachedTabs
    await panel.run(() =>
      updateTab(99, { title: 'Unrelated' }, {
        id: 99,
        windowId: 1,
        title: 'Unrelated',
      } as chrome.tabs.Tab),
    )
    expect(footer.attachedTabs).toBe(before)
  })
})
