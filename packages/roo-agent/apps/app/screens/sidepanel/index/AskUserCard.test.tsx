/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Nobody can approve what they cannot read, and a long question must not push
 * the buttons and the message box off the panel. The real cards run over a DOM
 * without layout: `heights` is what a browser would measure.
 */

import { beforeEach, expect, it, mock } from 'bun:test'
import { mountTree } from '@/modules/chat/chat-session.test-harness'

const heights = { scrollHeight: 0, clientHeight: 200 }
for (const name of ['scrollHeight', 'clientHeight'] as const) {
  Object.defineProperty(HTMLElement.prototype, name, {
    configurable: true,
    get: () => heights[name],
  })
}
Object.assign(globalThis, {
  ResizeObserver: class {
    constructor(private callback: () => void) {}
    observe() {
      this.callback()
    }
    disconnect() {}
  },
})

let request: Record<string, unknown>
const answered: unknown[] = []
mock.module('@/modules/ask-user/ask-user.hooks', () => ({
  usePendingQuestions: () => ({ data: [request] }),
  useAnswerQuestion: () => ({
    isPending: false,
    mutate: (answer: unknown) => answered.push(answer),
  }),
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => ({ conversationId: 'c', status: 'streaming' }),
}))
mock.module('@/modules/chat/conversation-runs.hooks', () => ({
  useRunningConversations: () => ({ data: ['c'] }),
}))

const { createElement } = await import('react')
const { AskUserCards } = await import('./AskUserCard')

const command = Array.from({ length: 60 }, (_, i) => `echo step ${i}`).join(
  '\n',
)
const HINT = 'Scroll to read all of it.'

beforeEach(() => {
  document.body.innerHTML = ''
  request = {
    id: 'q',
    conversationId: 'c',
    kind: 'approval',
    question: command,
    choices: [],
    createdAt: 1,
  }
})

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    ({ textContent }) => textContent === label,
  )

it('shows a long question to its end in a box that scrolls by itself', async () => {
  heights.scrollHeight = 1_200
  await mountTree(createElement(AskUserCards))
  const text = [...document.querySelectorAll('p')].find(
    ({ textContent }) => textContent === command,
  )
  expect(text?.className).toMatch(/\bmax-h-\S+/)
  expect(text?.className).toContain('overflow-y-auto')
  // Neither the buttons nor several cards may leave the panel.
  expect(text?.contains(button('Approve') ?? null)).toBe(false)
  expect(
    document.querySelector('[role=alert]')?.parentElement?.className,
  ).toMatch(/\bmax-h-\S+.*overflow-y-auto/)
  expect(document.body.textContent).toContain(HINT)
})

it('says nothing about scrolling when all of it is on the screen', async () => {
  heights.scrollHeight = 200
  await mountTree(createElement(AskUserCards))
  expect(button('Approve')).toBeDefined()
  expect(document.body.textContent).not.toContain(HINT)
})

it('has no Approve for a question that is cut off', async () => {
  request.incomplete = true
  await mountTree(createElement(AskUserCards))
  expect(button('Approve')).toBeUndefined()
  expect(button('Deny')).toBeDefined()
  expect(document.body.textContent).toContain('so it cannot be approved')
})

it('gives a long text without spaces places to break, and loses none of it', async () => {
  const line = `curl https://x.example/${'x'.repeat(99_000)}😀${'y'.repeat(700)}END`
  request.question = line
  await mountTree(createElement(AskUserCards))
  const text = [...document.querySelectorAll('p')].find(
    ({ textContent }) => textContent === line,
  )
  // Without them the panel stands still for seconds.
  expect(text?.querySelectorAll('wbr').length).toBeGreaterThan(190)
  expect(button('Approve')).toBeDefined()
})

it('leaves an ordinary question in one piece', async () => {
  await mountTree(createElement(AskUserCards))
  expect(document.querySelector('wbr')).toBeNull()
})

it('wraps long answer choices inside the card', async () => {
  request.kind = 'question'
  const long =
    'Send the full itemised invoice for October to the accounts team in London'
  request.choices = [long]
  await mountTree(createElement(AskUserCards))
  const choice = button(long)
  expect(choice?.className).toContain('whitespace-normal')
  expect(choice?.className).toContain('h-auto')
  expect(choice?.className).toContain('max-w-full')
  expect(choice?.className).toContain('text-left')
})
