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

const saved: string[] = []
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: () => ({
      getValue: async () => '',
      setValue: async (value: string) => {
        saved.push(value)
      },
      watch: () => () => {},
    }),
  },
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { usePersonalization } = await import('./personalizationStorage')

let root: ReturnType<typeof createRoot>
let setPersonalization: ((value: string) => void) | undefined

function Harness() {
  setPersonalization = usePersonalization().setPersonalization
  return null
}

beforeEach(async () => {
  saved.length = 0
  setPersonalization = undefined
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(Harness)))
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

it('saves what was typed when the page is left before the pause ends', async () => {
  await act(async () => setPersonalization?.('Call me Bob.'))
  expect(saved).toEqual([])
  await act(async () => root.unmount())
  expect(saved).toEqual(['Call me Bob.'])
})

it('saves what was typed when the page is hidden or closed', async () => {
  await act(async () => setPersonalization?.('I am allergic to nuts.'))
  expect(saved).toEqual([])
  dom.window.dispatchEvent(new dom.window.Event('pagehide'))
  expect(saved).toEqual(['I am allergic to nuts.'])
})
