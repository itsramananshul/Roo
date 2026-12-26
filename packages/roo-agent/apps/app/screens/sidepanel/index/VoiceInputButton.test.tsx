/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
} from 'bun:test'
import { parseHTML } from 'linkedom'
import type { VoiceSession } from '@/lib/voice/engines/types'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('sonner', () => ({
  toast: { error: () => {}, info: () => {}, dismiss: () => {} },
}))
mock.module('@/lib/voice/voiceSettings', () => {
  const settings = { engine: 'provider', autoSend: true }
  return {
    DEFAULT_VOICE_SETTINGS: settings,
    isMacPlatform: () => true,
    localEngineLabel: () => 'This Mac',
    readVoiceSettings: async () => settings,
    resolveVoiceEngine: () => 'provider',
    resolveVoiceLanguage: () => 'en',
    voiceSettingsStorage: { watch: () => () => {} },
    withVoiceDefaults: () => settings,
  }
})
mock.module('@/lib/browser/panelTab', () => ({
  resolvePanelTabId: async () => 1,
}))
mock.module('@/lib/voice/pushToTalkSignal', () => ({
  PENDING_PRESS_MAX_AGE_MS: 0,
  pushToTalkSignalStorage: {
    watch: () => () => {},
    getValue: async () => null,
  },
}))
mock.module('@/lib/voice/micPermission', () => ({
  openMicPermissionPage: () => {},
  openMicSiteSettings: () => {},
  queryMicPermission: async () => 'granted',
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))

/** Hands the words of the recording being written down to the composer. */
let writeDown: (words: string) => void
mock.module('@/lib/voice/engines/recorderEngine', () => ({
  createRecorderEngine: () => ({
    start: async (): Promise<VoiceSession> => ({
      stop: () =>
        new Promise<string>((resolve) => {
          writeDown = resolve
        }),
      cancel: () => {},
    }),
  }),
}))

const { act, createElement, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { VoiceInputButton } = await import('./VoiceInputButton')

let box = ''
let sent: { chatId: string | null; text: string }[] = []

function Composer({ chatId }: { chatId: string | null }) {
  const [input, setInput] = useState('')
  box = input
  return createElement(
    'form',
    {
      ref: (form: HTMLFormElement | null) => {
        if (!form) return
        form.requestSubmit = () => {
          sent.push({ chatId, text: box })
        }
        const button = form.querySelector('button')
        if (button) Object.defineProperty(button, 'form', { value: form })
      },
    },
    createElement(VoiceInputButton, {
      input,
      onInputChange: setInput,
      chatId,
    }),
  )
}

let root: ReturnType<typeof createRoot>
const open = (chatId: string | null) =>
  act(async () => root.render(createElement(Composer, { chatId })))

type Pointer = Record<'onPointerDown' | 'onPointerUp', (event: unknown) => void>
/** Holds the mic button down for a second, then lets go. */
const holdToTalk = async () => {
  const button = document.querySelector('button') as HTMLButtonElement
  const key = Object.keys(button).find((each) =>
    each.startsWith('__reactProps$'),
  )
  const pointer = () =>
    (button as unknown as Record<string, Pointer>)[key ?? ''] as Pointer
  const currentTarget = { setPointerCapture: () => {} }
  const pressedAt = Date.now()
  await act(async () => pointer().onPointerDown({ button: 0, currentTarget }))
  setSystemTime(pressedAt + 1000)
  await act(async () => pointer().onPointerUp({}))
}

beforeEach(async () => {
  sent = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await open('first')
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  setSystemTime()
})

describe('words that send themselves', () => {
  it('are sent in the chat they were spoken in', async () => {
    await holdToTalk()
    await act(async () => writeDown('buy milk'))
    expect(sent).toEqual([{ chatId: 'first', text: 'buy milk' }])
  })

  it('wait in the message box when another chat is open by then', async () => {
    await holdToTalk()
    await open('second')
    await act(async () => writeDown('buy milk'))
    expect(sent).toEqual([])
    expect(box).toBe('buy milk')
  })

  it('wait in the message box while another chat is being opened', async () => {
    await holdToTalk()
    await open(null)
    await act(async () => writeDown('buy milk'))
    await open('second')
    expect(sent).toEqual([])
    expect(box).toBe('buy milk')
  })

  it('are sent when their chat is open again by then', async () => {
    await holdToTalk()
    await open('second')
    await open('first')
    await act(async () => writeDown('buy milk'))
    expect(sent).toEqual([{ chatId: 'first', text: 'buy milk' }])
  })
})
