import { afterEach, beforeEach, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const { act, createElement, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ShortcutRecorder } = await import('./ShortcutRecorder')

let root: ReturnType<typeof createRoot>
let focused: HTMLElement | null = null
const originalFocus = dom.HTMLElement.prototype.focus

function Host() {
  const [recording, setRecording] = useState(false)
  return createElement(ShortcutRecorder, {
    isMac: true,
    recording,
    setRecording,
    onRecorded: () => {},
  })
}

beforeEach(() => {
  focused = null
  dom.HTMLElement.prototype.focus = function focus(this: HTMLElement) {
    focused = this
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  dom.HTMLElement.prototype.focus = originalFocus
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

it('returns focus to Record shortcut after recording stops', async () => {
  await act(async () => root.render(createElement(Host)))
  const record = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Record shortcut'),
  )
  if (!record) throw new Error('missing record button')
  await act(async () => record.click())

  const cancel = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Cancel',
  )
  if (!cancel) throw new Error('missing cancel button')
  await act(async () => cancel.click())
  expect(focused?.textContent).toContain('Record shortcut')
})
