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

type PickerProps =
  import('@/components/elements/tab-picker-popover').TabPickerMentionPopoverProps
let picker: PickerProps
mock.module('@/components/elements/tab-picker-popover', () => ({
  TabPickerPopover: (props: PickerProps) => {
    picker = props
    return null
  },
}))
mock.module('@/lib/browser/helpers', () => ({
  getAgentServerUrl: async () => 'http://127.0.0.1:1',
}))
mock.module('./PointAtButton', () => ({ PointAtButton: () => null }))
mock.module('./VoiceInputButton', () => ({ VoiceInputButton: () => null }))

const { act, createElement, useLayoutEffect, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ChatInput } = await import('./ChatInput')

let text = ''
let caret = 0
let sent: string[] = []
let addedFiles: File[] = []
let setInputFromCode: ((value: string) => void) | undefined
let composer: import('./ChatInput').ChatInputHandle | null = null

function Composer({ draft }: { draft: string }) {
  const [input, setInput] = useState(draft)
  text = input
  setInputFromCode = setInput
  return createElement(ChatInput, {
    ref: (handle) => {
      composer = handle
    },
    chatId: 'chat',
    input,
    status: 'ready',
    onInputChange: setInput,
    onSubmit: () => sent.push(input),
    onStop: () => {},
    selectedTabs: [],
    onToggleTab: () => {},
    onAddFiles: (files: File[]) => addedFiles.push(...files),
  })
}

let root: ReturnType<typeof createRoot>

/** Shows the composer with `draft` in it and the caret at `position`. */
async function open(draft = '', position = draft.length) {
  caret = position
  await act(async () => root.render(createElement(Composer, { draft })))
}

/** The handlers React attached to the element. */
function handlers(selector: string) {
  const element = document.querySelector(selector) as HTMLElement
  const key = Object.keys(element).find((each) =>
    each.startsWith('__reactProps$'),
  )
  return (
    element as unknown as Record<
      string,
      Record<string, (event: unknown) => void>
    >
  )[key ?? '']
}

/** Types `value` at the caret, one character at a time. */
async function type(value: string) {
  const field = document.querySelector('textarea') as HTMLTextAreaElement
  for (const character of value) {
    const next = text.slice(0, caret) + character + text.slice(caret)
    caret += 1
    Object.defineProperty(field, 'selectionStart', {
      value: caret,
      configurable: true,
    })
    await act(async () => {
      handlers('textarea').onChange({ target: { value: next } })
    })
  }
}

beforeEach(() => {
  sent = []
  addedFiles = []
  setInputFromCode = undefined
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('undo in the composer', () => {
  it('leaves user typing to the textarea, so undo can bring it back', async () => {
    await open('first text')
    const field = document.querySelector('textarea') as HTMLTextAreaElement
    expect(field.value).toBe('first text')
    expect('value' in handlers('textarea')).toBe(false)
  })

  it('shows text set by code', async () => {
    await open('first text')
    await act(async () => setInputFromCode?.('from code'))
    const field = document.querySelector('textarea') as HTMLTextAreaElement
    expect(field.value).toBe('from code')
  })

  it('keeps the default at what is typed, so undo goes step by step', async () => {
    await open()
    await type('new')
    expect(handlers('textarea').defaultValue as unknown).toBe('new')
  })

  it('puts the caret behind text from code, and leaves it alone in typing', async () => {
    await open()
    const field = document.querySelector('textarea') as HTMLTextAreaElement
    const carets: number[] = []
    field.setSelectionRange = (start) => {
      carets.push(start ?? -1)
    }
    // An untouched box shows its default, so it has the new text already.
    Object.defineProperty(field, 'value', {
      get: () => handlers('textarea').defaultValue,
      configurable: true,
    })
    await act(async () => setInputFromCode?.('from code'))
    expect(carets).toEqual(['from code'.length])
    caret = 4
    await type('!')
    expect(text).toBe('from! code')
    expect(carets).toEqual(['from code'.length])
  })
})

describe('a key right after the composer was drawn for another reason', () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  // act() runs every effect at once, which hides the moment this is about.
  beforeEach(() => {
    environment.IS_REACT_ACT_ENVIRONMENT = false
  })
  afterEach(() => {
    environment.IS_REACT_ACT_ENVIRONMENT = true
  })
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50))

  it('leaves the caret in the middle of the text', async () => {
    let drawAgain: (count: number) => void = () => {}
    let afterDrawing: (() => void) | undefined
    function Owner() {
      const [count, setCount] = useState(0)
      drawAgain = setCount
      useLayoutEffect(() => {
        if (afterDrawing) queueMicrotask(afterDrawing)
        afterDrawing = undefined
      }, [count])
      return createElement(Composer, { draft: 'hello world' })
    }
    root.render(createElement(Owner))
    await wait()

    const field = document.querySelector('textarea') as HTMLTextAreaElement
    let value = 'hello world'
    Object.defineProperty(field, 'value', {
      get: () => value,
      set: (next: string) => {
        value = next
      },
      configurable: true,
    })
    const carets: number[] = []
    field.setSelectionRange = (start) => {
      carets.push(start ?? -1)
    }
    afterDrawing = () => {
      value = 'hello Xworld'
      const { window } = globalThis as unknown as { window: { event: unknown } }
      window.event = { type: 'input' }
      handlers('textarea').onChange({ target: { value } })
      window.event = undefined
    }
    drawAgain(1)
    await wait()
    expect(text).toBe('hello Xworld')
    expect(carets).toEqual([])
  })
})

describe('text put in front of what is typed', () => {
  const field = () => {
    const box = document.querySelector('textarea') as HTMLTextAreaElement
    return Object.assign(box, {
      setSelectionRange: (start: number, end: number) => {
        Object.defineProperties(box, {
          selectionStart: { value: start, configurable: true },
          selectionEnd: { value: end, configurable: true },
        })
      },
    })
  }

  it('leaves the caret where the typing goes on', async () => {
    await open()
    field().setSelectionRange(0, 0)
    await act(async () => composer?.prepend('old text '))
    expect(text).toBe('old text ')
    expect(field().value).toBe('old text ')
    expect(field().selectionStart).toBe('old text '.length)
  })

  it('keeps a key that is pressed before it is drawn', async () => {
    await open()
    await type('n')
    const box = field()
    box.value = 'n'
    box.setSelectionRange(1, 1)
    await act(async () => {
      composer?.prepend('old text ')
      const next = `${box.value}e`
      box.value = next
      box.setSelectionRange(next.length, next.length)
      handlers('textarea').onChange({ target: { value: next } })
    })
    expect(text).toBe('old text ne')
    expect(box.value).toBe('old text ne')
  })

  it('moves an open @ along', async () => {
    await open()
    await type('@do')
    const box = field()
    box.value = '@do'
    box.setSelectionRange(3, 3)
    await act(async () => composer?.prepend('compare '))
    caret = text.length
    await type('c')
    expect(picker.isOpen).toBe(true)
    expect(picker.filterText).toBe('doc')
  })
})

describe('typing @ in the composer', () => {
  it('offers the open tabs', async () => {
    await open()
    await type('ask @')
    expect(picker.isOpen).toBe(true)
    await type('doc')
    expect(picker.filterText).toBe('doc')
  })

  it('lets go of an @ that turned out to be ordinary text', async () => {
    await open()
    await type('meet @ 5pm')
    expect(picker.isOpen).toBe(false)
    expect(text).toBe('meet @ 5pm')
  })

  it('offers the open tabs in the middle of a written message', async () => {
    await open('compare  and tell me', 'compare '.length)
    await type('@do')
    expect(picker.isOpen).toBe(true)
    expect(picker.filterText).toBe('do')
    await type(' ')
    expect(picker.isOpen).toBe(false)
    expect(text).toBe('compare @do  and tell me')
  })

  it('stays open after a tab was picked, to pick more', async () => {
    await open()
    await type('ask @')
    await act(async () => picker.onToggleTab({ id: 1 } as chrome.tabs.Tab))
    await type(' ')
    expect(picker.isOpen).toBe(true)
  })

  it('sends the message written on after a tab was picked', async () => {
    await open()
    await type('compare @zebra')
    await act(async () => picker.onToggleTab({ id: 1 } as chrome.tabs.Tab))
    await type(' with the others')
    expect(picker.isOpen).toBe(false)
    await act(async () =>
      handlers('form').onSubmit({ preventDefault: () => {} }),
    )
    expect(sent).toEqual(['compare @zebra with the others'])
  })

  it('points the message box at the highlighted tab option', async () => {
    await open()
    await type('ask @')
    const field = document.querySelector('textarea') as HTMLTextAreaElement
    expect(field.getAttribute('aria-expanded')).toBe('true')
    await act(async () => picker.onActiveOptionChange?.('tab-option-2'))
    expect(field.getAttribute('aria-activedescendant')).toBe('tab-option-2')
  })

  it('offers the tabs again for a second @ after a pick', async () => {
    await open()
    await type('compare @zebra')
    await act(async () => picker.onToggleTab({ id: 1 } as chrome.tabs.Tab))
    await type(' @li')
    expect(picker.isOpen).toBe(true)
    expect(picker.filterText).toBe('li')
    await type(' ')
    expect(picker.isOpen).toBe(false)
    expect(text).toBe('compare @zebra @li ')
  })
})

describe('stopping a run from the keyboard', () => {
  it('returns focus to the message box', async () => {
    let stopped = 0
    await act(async () =>
      root.render(
        createElement(ChatInput, {
          chatId: 'chat',
          input: '',
          status: 'streaming',
          onInputChange: () => {},
          onSubmit: () => {},
          onStop: () => {
            stopped += 1
          },
          selectedTabs: [],
          onToggleTab: () => {},
        }),
      ),
    )
    const field = document.querySelector('textarea') as HTMLTextAreaElement
    let focused = false
    ;(field as unknown as { focus: () => void }).focus = () => {
      focused = true
    }
    const stop = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Stop'),
    )
    if (!stop) throw new Error('missing stop button')
    const key = Object.keys(stop).find((each) =>
      each.startsWith('__reactProps$'),
    )
    const stopProps = (
      stop as unknown as Record<string, { onClick: (event: unknown) => void }>
    )[key ?? '']
    await act(async () => stopProps.onClick({}))
    expect(stopped).toBe(1)
    expect(focused).toBe(true)
  })
})

describe('pasting and dropping in the composer', () => {
  const picture = () => new File(['png'], 'image.png', { type: 'image/png' })
  const dataPicture = () => {
    const bytes = new Uint8Array(33)
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8)
    const view = new DataView(bytes.buffer)
    view.setUint32(16, 200)
    view.setUint32(20, 100)
    return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
  }

  it('pastes the text when the clipboard also holds a picture', async () => {
    await open()
    let prevented = 0
    await act(async () =>
      handlers('textarea').onPaste({
        clipboardData: {
          files: [picture()],
          getData: (type: string) =>
            type === 'text/plain' ? 'Name\tPrice' : '',
        },
        preventDefault: () => {
          prevented += 1
        },
      }),
    )
    expect(prevented).toBe(0)
    expect(addedFiles).toHaveLength(0)
  })

  it('attaches a picture pasted without text', async () => {
    await open()
    let prevented = 0
    await act(async () =>
      handlers('textarea').onPaste({
        clipboardData: {
          files: [picture()],
          getData: () => '',
        },
        preventDefault: () => {
          prevented += 1
        },
      }),
    )
    expect(prevented).toBe(1)
    expect(addedFiles).toHaveLength(1)
  })

  it('pastes the text and attaches a picture selected with it', async () => {
    await open()
    let prevented = 0
    await act(async () => {
      handlers('textarea').onPaste({
        clipboardData: {
          files: [],
          getData: (type: string) =>
            type === 'text/plain'
              ? 'Look at this'
              : type === 'text/html'
                ? `<p>Look at this</p><img src="${dataPicture()}">`
                : '',
        },
        preventDefault: () => {
          prevented += 1
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(prevented).toBe(0)
    expect(addedFiles).toHaveLength(1)
    expect(addedFiles[0]?.type).toBe('image/png')
  })

  it('says that pictures load, takes a screenshot meanwhile and then sends all', async () => {
    const realFetch = globalThis.fetch
    const answers: Array<() => void> = []
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        const png = Buffer.from(dataPicture().split(',')[1] ?? '', 'base64')
        answers.push(() => resolve(new Response(png)))
      })) as unknown as typeof fetch
    const paste = (files: File[], data: Record<string, string>) =>
      act(async () => {
        handlers('textarea').onPaste({
          clipboardData: { files, getData: (type: string) => data[type] ?? '' },
          preventDefault: () => {},
        })
        await Bun.sleep(5)
      })
    const send = () =>
      act(async () => handlers('form').onSubmit({ preventDefault() {} }))
    try {
      await open('Look at these')
      await paste([], {
        'text/plain': 'Look',
        'text/html':
          '<p>Look</p><img src="https://a.test/1.png"><img src="https://a.test/2.png">',
      })
      expect(answers).toHaveLength(2)
      expect(document.body.textContent).toContain('Loading pictures…')
      await send()
      expect(sent).toEqual([])

      await paste([picture()], {})
      expect(addedFiles.map((file) => file.name)).toEqual(['image.png'])

      await act(async () => {
        for (const answer of answers.toReversed()) answer()
        await Bun.sleep(5)
      })
      expect(addedFiles.map((file) => file.name)).toEqual([
        'image.png',
        '1.png',
        '2.png',
      ])
      expect(document.body.textContent).not.toContain('Loading pictures…')
      await send()
      expect(sent).toEqual(['Look at these'])
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('attaches a Word picture when only that picture was selected', async () => {
    await open()
    await act(async () =>
      handlers('textarea').onPaste({
        clipboardData: {
          files: [picture()],
          getData: (type: string) =>
            type === 'text/plain'
              ? 'image.png'
              : type === 'text/html'
                ? '<img src="file:///C:/Users/me/image.png" width="200" height="100">'
                : '',
        },
        preventDefault: () => {},
      }),
    )
    expect(addedFiles).toHaveLength(1)
  })

  it('lets dropped text reach the box and still attaches dropped files', async () => {
    await open()
    let prevented = 0
    const textarea = document.querySelector('textarea')
    const event = (files: File[], types = ['Files']) => ({
      target: textarea,
      dataTransfer: { files, types },
      preventDefault: () => {
        prevented += 1
      },
    })
    await act(async () => handlers('section').onDrop(event([], ['text/plain'])))
    expect(prevented).toBe(0)
    await act(async () => handlers('section').onDrop(event([picture()])))
    expect(prevented).toBe(1)
    expect(addedFiles).toHaveLength(1)
    await act(async () =>
      handlers('section').onDrop(event([], ['text/uri-list'])),
    )
    expect(prevented).toBe(2)
  })
})

describe('an @name at the end of a message', () => {
  const enter = () =>
    handlers('textarea').onKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      nativeEvent: {},
      preventDefault() {},
      currentTarget: {
        form: {
          requestSubmit: () =>
            handlers('form').onSubmit({ preventDefault() {} }),
        },
      },
    })

  it('sends the message with the name when Send is pressed', async () => {
    await open()
    await type('write to @bob')
    expect(picker.isOpen).toBe(true)
    await act(async () => handlers('form').onSubmit({ preventDefault() {} }))
    expect(sent).toEqual(['write to @bob'])
    expect(text).toBe('write to @bob')
  })

  it('sends the message with the name when Enter is pressed', async () => {
    await open()
    await type('write to @bob')
    expect(picker.isOpen).toBe(true)
    await act(async () => enter())
    expect(sent).toEqual(['write to @bob'])
    expect(text).toBe('write to @bob')
  })

  it('keeps the name when the picker is closed with Escape', async () => {
    await open()
    await type('write to @bob')
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Escape',
        preventDefault() {},
        nativeEvent: {},
      }),
    )
    expect(text).toBe('write to @bob')
  })

  it('keeps the name when the picker is closed with Tab', async () => {
    await open()
    await type('write to @bob')
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Tab',
        preventDefault() {},
        nativeEvent: {},
      }),
    )
    expect(text).toBe('write to @bob')
  })
})

describe('typing @ just before a word', () => {
  it('filters by what was typed and keeps the word after it', async () => {
    await open('compare these shops', 'compare '.length)
    await type('@zeb')
    expect(picker.isOpen).toBe(true)
    expect(picker.filterText).toBe('zeb')
    await act(async () => picker.onClose())
    expect(text).toBe('compare @zebthese shops')
  })
})

describe('a very narrow composer', () => {
  // At 200% zoom the panel is about 200 CSS px wide: the field needs a
  // readable width of its own and the inline tools move to the line below.
  it('lets the inline tools drop below the text field', async () => {
    await open()
    const field = document.querySelector('textarea') as HTMLTextAreaElement
    expect(field.className).toContain('min-w-[8rem]')
    const row = field.parentElement
    expect(row?.className).toContain('flex-wrap')
    const tools = row?.querySelector('div')
    expect(tools?.className).toContain('ml-auto')
    expect(tools?.className).toContain('shrink-0')
  })

  it('keeps the option buttons in one row that scrolls sideways', async () => {
    await open()
    const options = document.querySelector('[data-composer-options]')
    expect(options?.className).toContain('flex-wrap')
    expect(options?.className).toContain('max-[280px]:flex-nowrap')
    expect(options?.className).toContain('max-[280px]:overflow-x-auto')
    expect(options?.className).toContain('max-[280px]:*:shrink-0')
  })
})
