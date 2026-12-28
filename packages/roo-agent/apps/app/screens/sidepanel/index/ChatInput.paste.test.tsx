/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/components/elements/tab-picker-popover', () => ({
  TabPickerPopover: () => null,
}))
mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:1',
}))
mock.module('./PointAtButton', () => ({ PointAtButton: () => null }))
mock.module('./VoiceInputButton', () => ({ VoiceInputButton: () => null }))

const { act, createElement, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ChatInput } = await import('./ChatInput')

function Wrapper({
  status,
  attachable,
  error,
}: {
  status: 'ready' | 'streaming'
  attachable: boolean
  error: (message: string) => void
}) {
  const [input, setInput] = useState('')
  return createElement(ChatInput, {
    chatId: 'chat',
    input,
    status,
    onInputChange: setInput,
    onSubmit: () => {},
    onStop: () => {},
    selectedTabs: [],
    onToggleTab: () => {},
    onAddFiles: attachable ? () => {} : undefined,
    onAttachmentError: error,
  })
}

function pastePicture() {
  const field = document.querySelector('textarea') as HTMLTextAreaElement
  const file = new File(['png'], 'shot.png', { type: 'image/png' })
  const event = new dom.window.Event('paste', {
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files: [file],
      items: [{ kind: 'file', getAsFile: () => file }],
      getData: () => '',
    },
  })
  return act(async () => {
    field.dispatchEvent(event)
  })
}

/** Drags a file over the message box and drops it; false if Chrome would open it. */
async function dropFile() {
  const field = document.querySelector('textarea') as HTMLTextAreaElement
  const file = new File(['text'], 'notes.txt', { type: 'text/plain' })
  let isTaken = true
  for (const type of ['dragover', 'drop']) {
    const event = new dom.window.Event(type, {
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: type === 'drop' ? [file] : [], types: ['Files'] },
    })
    await act(async () => {
      field.dispatchEvent(event)
    })
    isTaken &&= event.defaultPrevented
    expect(document.body.textContent).not.toContain('Drop to attach')
  }
  return isTaken
}

let root: ReturnType<typeof createRoot>
const errors: string[] = []

beforeEach(() => {
  errors.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('pasting or dropping a file when it cannot be attached', () => {
  it('says why while Roo is working', async () => {
    await act(async () =>
      root.render(
        createElement(Wrapper, {
          status: 'streaming',
          attachable: true,
          error: (message) => errors.push(message),
        }),
      ),
    )
    await pastePicture()
    expect(errors).toEqual(['Attach files after Roo finishes this reply.'])
    expect(await dropFile()).toBe(true)
    expect(errors).toEqual(Array(2).fill(errors[0]))
  })

  it('says why in the full-page chat', async () => {
    await act(async () =>
      root.render(
        createElement(Wrapper, {
          status: 'ready',
          attachable: false,
          error: (message) => errors.push(message),
        }),
      ),
    )
    await pastePicture()
    expect(errors).toEqual([
      'Files can’t be attached in the full-page chat yet.',
    ])
    expect(await dropFile()).toBe(true)
    expect(errors).toEqual(Array(2).fill(errors[0]))
  })
})
