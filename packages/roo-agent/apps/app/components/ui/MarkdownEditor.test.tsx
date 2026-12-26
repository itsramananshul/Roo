/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, {
    event: undefined,
    getSelection: () => null,
    getComputedStyle: () => ({ direction: 'ltr' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  }),
  document: dom.document,
  getSelection: () => null,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
  MutationObserver: class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  },
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Element: dom.Element,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

// The real editor without its toolbar, whose menus need a full browser.
// Copied, because the mock below replaces the module in place.
const mdx = { ...(await import('@mdxeditor/editor')) }
let realm: import('@mdxeditor/editor').Realm
const spyPlugin = mdx.realmPlugin({
  init(created) {
    realm = created
  },
})
const { act, createElement, useState } = await import('react')
mock.module('@mdxeditor/editor/style.css', () => ({}))
mock.module('@mdxeditor/editor', () => ({
  ...mdx,
  toolbarPlugin: () => spyPlugin(),
}))
const { createRoot } = await import('react-dom/client')
const { MarkdownEditor } = await import('./MarkdownEditor')

let saved = ''
/** Storage answers after the page is on screen. */
let load: (stored: string) => void
let root: ReturnType<typeof createRoot>

function Page() {
  const [value, setValue] = useState('')
  load = setValue
  return createElement(MarkdownEditor, {
    value,
    onChange: (next: string) => {
      saved = next
      setValue(next)
    },
  })
}

const settle = () => act(async () => void (await Bun.sleep(20)))

async function open(stored: string) {
  saved = stored
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(Page)))
  await act(async () => load(stored))
  await settle()
}

const editor = () => {
  const current = realm.getValue(mdx.rootEditor$)
  if (!current) throw new Error('No editor')
  return current
}

/** Everything the editor shows, as the user reads it. */
const shown = () =>
  editor()
    .getEditorState()
    .read(() => mdx.lexical.$getRoot().getTextContent())

async function typeAtEnd(text: string) {
  await act(async () => {
    editor().update(() => {
      mdx.lexical.$getRoot().selectEnd().insertText(text)
    })
  })
  await settle()
}

async function paste(text: string) {
  await act(async () => {
    editor().update(() => {
      mdx.lexical.$getRoot().selectEnd()
    })
  })
  const target = document.querySelector('.mdx-editor-themed') as HTMLElement
  const key = Object.keys(target).find((each) =>
    each.startsWith('__reactProps$'),
  )
  // Lexical keeps the caret it knows during a paste.
  Object.assign(window, { event: { type: 'paste' } })
  await act(async () => {
    ;(
      target as unknown as Record<string, Record<string, (e: unknown) => void>>
    )[key ?? ''].onPasteCapture({
      clipboardData: { getData: () => text },
      preventDefault() {},
      stopPropagation() {},
    })
  })
  Object.assign(window, { event: undefined })
  await settle()
}

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

const UNREADABLE: [string, string, string[]][] = [
  [
    'an address in <...>',
    '# About me\n- Bob <bob@example.com>\n- likes tea',
    ['About me', '<bob@example.com>', 'likes tea'],
  ],
  [
    'a code block',
    '## My setup\n- run this:\n\n```\nnpm start\n```\n- then test',
    ['My setup', 'run this:', 'npm start', 'then test'],
  ],
  [
    'a picture',
    '# Me\n![photo](https://e.com/a.png)\nand `a < b`',
    ['Me', '!photo', 'a < b'],
  ],
  ['a line break tag', '# Hi\nline<br>two', ['Hi', 'line<br>two']],
  [
    'a link definition',
    '- see [docs]\n\n[docs]: https://e.com',
    ['docs', 'https://e.com'],
  ],
  [
    'an indented code block in a quote',
    '> ~~~js\n> a\n> ~~~\n\n1. <b',
    ['js', 'a', '<b'],
  ],
]

for (const [name, text, parts] of UNREADABLE) {
  it(`keeps the saved text when ${name} is pasted`, async () => {
    await open('I am Bob and I live in Paris.')
    await paste(text)
    for (const part of parts) expect(shown()).toContain(part)
    expect(saved).toContain('I am Bob and I live in Paris.')
    await typeAtEnd(' More words')
    expect(saved).toContain('I am Bob and I live in Paris.')
    expect(saved).toContain('More words')
    // What was saved is read back in full.
    const everything = shown().trim()
    await act(async () => root.unmount())
    await open(saved)
    expect(shown().trim()).toBe(everything)
  })

  it(`shows and saves stored text with ${name}`, async () => {
    await open(text)
    for (const part of parts) expect(shown()).toContain(part)
    expect(saved).toBe(text)
    await typeAtEnd(' More words')
    expect(saved).toContain('More words')
  })
}

it('keeps formatting it can read', async () => {
  await open('Intro')
  await paste('About\n\n* <u>likes</u> **tea**')
  expect(saved).toContain('* <u>likes</u> **tea**')
})
