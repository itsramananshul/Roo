import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/lib/theme/queue-style-storage', () => ({
  useQueueStyle: () => ['card'],
}))
const view = {
  steers: [
    {
      id: 's1',
      text: 'use the blue one',
      state: 'queued',
      editable: true,
    },
  ],
  save: () => {},
  sendNow: () => {},
  remove: () => {},
}
mock.module('./steer-queue-view.hooks', () => ({
  STEER_STATE_TEXT: { queued: 'Waiting' },
  useSteerQueueView: () => view,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { SteerQueueCard } = await import('./SteerQueueCard')

let root: ReturnType<typeof createRoot>
let focused: HTMLElement | null = null
const originalFocus = dom.HTMLElement.prototype.focus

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

it('returns focus to the edit button after cancelling an edit', async () => {
  await act(async () => root.render(createElement(SteerQueueCard)))
  const edit = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Edit queued message'),
  )
  if (!edit) throw new Error('missing edit button')
  await act(async () => edit.click())

  const field = document.querySelector('textarea') as HTMLTextAreaElement
  const key = Object.keys(field).find((each) =>
    each.startsWith('__reactProps$'),
  )
  const onKeyDown = (
    field as unknown as Record<string, { onKeyDown: (event: unknown) => void }>
  )[key ?? ''].onKeyDown
  await act(async () =>
    onKeyDown({
      key: 'Escape',
      nativeEvent: { isComposing: false },
      preventDefault() {},
    }),
  )

  expect(focused?.textContent).toContain('Edit queued message')
})
