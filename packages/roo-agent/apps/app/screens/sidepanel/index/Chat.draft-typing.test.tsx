/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What someone does in the very moment the unsent text comes back after the
 * browser reloaded the side panel. The real screen, footer and text box run;
 * only their neighbours and the microphone are stand-ins.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  mountTree,
  resetServer,
  server,
  storageTiming,
} from '@/modules/chat/chat-session.test-harness'

const nothing = () => null
type Talk = Parameters<
  typeof import('@/lib/voice/usePushToTalk')['usePushToTalk']
>[0]
let talk: Talk
mock.module('@/lib/voice/usePushToTalk', () => ({
  usePushToTalk: (options: Talk) => {
    talk = options
    return {
      phase: null,
      transcribing: false,
      startedAt: null,
      interim: '',
      mode: null,
      settings: { shortcutEnabled: false, autoSend: false },
      buttonProps: {},
    }
  },
}))
mock.module('@/components/elements/tab-picker-popover', () => ({
  TabPickerPopover: nothing,
}))
mock.module('@/components/elements/AppSelector', () => ({
  AppSelector: nothing,
}))
mock.module('@/components/elements/workspace-selector', () => ({
  WorkspaceSelector: nothing,
}))
mock.module('@/modules/mcp/user-integrations.hooks', () => ({
  useGetUserMCPIntegrations: () => ({ data: undefined }),
}))
mock.module('@/modules/workspace/workspace.hooks', () => ({
  useWorkspace: () => ({ selectedFolder: null }),
}))
mock.module('./ChatAccessModeToggle', () => ({ ChatAccessModeToggle: nothing }))
mock.module('./PointAtButton', () => ({ PointAtButton: nothing }))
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

// What the footer needs of the browser, and the harness has not.
Object.assign(chrome.tabs, {
  onActivated: { addListener: () => {}, removeListener: () => {} },
})
for (const name of ['Input', 'TextArea', 'Select', 'Button'])
  (globalThis as Record<string, unknown>)[`HTML${name}Element`] ??= class {}
document.hasFocus ??= () => false

const { createElement } = await import('react')
const { Chat } = await import('./Chat')
const { ChatSessionProvider } = await import(
  '@/modules/chat/chat-session-context'
)
const { PanelDraftKeeper } = await import('@/modules/chat/panel-draft')
const { readPanelDraft, writePanelDraft } = await import(
  '@/lib/browser/panelDraftStorage'
)

const { take } = PanelDraftKeeper.prototype
let justBefore: (() => void) | undefined
let rightAfter: (() => void) | undefined
let panel: Awaited<ReturnType<typeof mountTree>>

/** The text box, with the caret that the test's page does not have. */
const box = () => {
  const field = document.querySelector('textarea') as HTMLTextAreaElement
  field.setSelectionRange ??= (start, end) => {
    field.selectionStart = start ?? 0
    field.selectionEnd = end ?? 0
  }
  return field
}
const handlers = (selector: string) => {
  const element = document.querySelector(selector) as unknown as Record<
    string,
    Record<string, (event: unknown) => void>
  >
  const key = Object.keys(element).find((each) =>
    each.startsWith('__reactProps$'),
  )
  return element[key ?? '']
}
const type = (text: string) => {
  const field = box()
  const caret = field.selectionStart ?? 0
  const value = field.value.slice(0, caret) + text + field.value.slice(caret)
  field.value = value
  field.setSelectionRange(caret + text.length, caret + text.length)
  handlers('textarea').onChange({ target: { value } })
}
const pressEnter = () => handlers('form').onSubmit({ preventDefault() {} })
const say = (text: string) =>
  talk.onTranscript(text, { hold: false, spokenIn: null })
const sent = () => server.turns.map((turn) => turn.message)
const comeBack = async () => {
  // As in the browser: `act` would draw everything before the next event.
  const page = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  page.IS_REACT_ACT_ENVIRONMENT = false
  await Bun.sleep(300)
  page.IS_REACT_ACT_ENVIRONMENT = true
  storageTiming.getMs = 0
  await panel.settle(100)
}

beforeEach(async () => {
  await resetServer()
  await writePanelDraft(7, {
    conversationId: 'gone',
    isNew: true,
    text: 'old text ',
    attachedTabIds: [],
  })
  PanelDraftKeeper.prototype.take = function (chat) {
    const saved = take.call(this, chat)
    if (saved) {
      justBefore?.()
      queueMicrotask(() => queueMicrotask(() => rightAfter?.()))
    }
    return saved
  }
  storageTiming.getMs = 80
  panel = await mountTree(
    createElement(ChatSessionProvider, null, createElement(Chat)),
  )
  box().setSelectionRange(0, 0)
  await panel.run(() => type('new'))
})
afterEach(async () => {
  justBefore = undefined
  rightAfter = undefined
  storageTiming.getMs = 0
  PanelDraftKeeper.prototype.take = take
  await panel.unmount()
})

describe('right after the text came back', () => {
  it('has the caret behind what was typed meanwhile', async () => {
    await comeBack()
    expect(box().value).toBe('old text new')
    expect(box().selectionStart).toBe('old text new'.length)
  })

  it('adds the next key', async () => {
    rightAfter = () => type('X')
    await comeBack()
    expect(box().value).toBe('old text newX')
    expect((await readPanelDraft(7))?.text).toBe('old text newX')
  })

  it('sends all of it on Enter', async () => {
    rightAfter = pressEnter
    await comeBack()
    expect(sent()).toEqual(['old text new'])
    expect(box().value).toBe('')
  })

  it('adds what was dictated', async () => {
    rightAfter = () => say('spoken')
    await comeBack()
    expect(box().value).toBe('old text new spoken')
  })
})

describe('just before the text comes back', () => {
  it('keeps what was dictated', async () => {
    justBefore = () => say('spoken')
    await comeBack()
    expect(box().value).toBe('old text new spoken')
  })

  it('does not keep what Enter sent', async () => {
    justBefore = pressEnter
    await comeBack()
    expect(sent()).toEqual(['new'])
    expect(box().value).toBe('old text ')
    expect((await readPanelDraft(7))?.text).toBe('old text ')
  })
})
