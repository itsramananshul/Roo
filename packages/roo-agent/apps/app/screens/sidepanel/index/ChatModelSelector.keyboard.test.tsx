import { afterEach, expect, it, mock } from 'bun:test'
import { handlersOf, removeDialog, showDialog } from '@/lib/testing/dialog-dom'

let focused: HTMLElement | null = null
Object.defineProperty(document, 'activeElement', {
  configurable: true,
  get: () => (focused?.isConnected ? focused : document.body),
})
Object.defineProperty(HTMLElement.prototype, 'focus', {
  configurable: true,
  value(this: HTMLElement) {
    if (!this.isConnected) return
    focused = this
    this.dispatchEvent(new window.Event('focusin', { bubbles: true }))
  },
})

const models = [
  { id: 'alpha', name: 'Model alpha' },
  { id: 'beta', name: 'Model beta' },
  { id: 'gamma', name: 'Model gamma' },
  { id: 'delta', name: 'Model delta' },
]
mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgentModels: () => ({
    data: { models },
    isLoading: false,
    error: null,
  }),
}))

const { act, createElement } = await import('react')
const { ChatModelSelector } = await import('./ChatModelSelector')

afterEach(async () => {
  focused = null
  await removeDialog()
})

const press = (element: Element | null | undefined, key: string) => {
  if (!element) throw new Error('missing element')
  const event = new window.Event('keydown', {
    bubbles: true,
    cancelable: true,
  })
  Object.assign(event, { key })
  element.dispatchEvent(event)
}

async function openSelector(chosen: string[] = []) {
  await showDialog(
    createElement(ChatModelSelector, {
      agentId: 'agent-1',
      onModelChange: (modelId: string | undefined) =>
        chosen.push(String(modelId)),
    }),
  )
  const trigger = document.querySelector('button[aria-haspopup=menu]')
  await act(async () => {
    if (trigger)
      handlersOf(trigger).onKeyDown?.({ key: 'Enter', preventDefault() {} })
    await new Promise((done) => setTimeout(done, 0))
  })
  return document.querySelector('input[aria-label="Search models"]')
}

it('focuses the search box when the model menu opens', async () => {
  const input = await openSelector()
  expect(input).not.toBeNull()
  expect(document.activeElement === input).toBe(true)
})

it('moves from the search box to the first result and picks it', async () => {
  const chosen: string[] = []
  const input = await openSelector(chosen)
  await act(async () => {
    handlersOf(input).onChange({ target: { value: 'gam' } })
    await new Promise((done) => setTimeout(done, 0))
  })
  const item = document.querySelector('[role=menuitemradio]')
  expect(item?.textContent).toContain('Model gamma')
  await act(async () => {
    press(input, 'ArrowDown')
  })
  expect(document.activeElement === item).toBe(true)
  await act(async () => {
    press(document.activeElement, 'Enter')
  })
  expect(chosen).toEqual(['gamma'])
})

it('picks the first shown model with Enter in the search box', async () => {
  const chosen: string[] = []
  const input = await openSelector(chosen)
  await act(async () => {
    handlersOf(input).onChange({ target: { value: 'gam' } })
    await new Promise((done) => setTimeout(done, 0))
  })
  await act(async () => {
    press(input, 'Enter')
  })
  expect(chosen).toEqual(['gamma'])
})

it('does not clear the model when Enter is pressed in an empty search box', async () => {
  const chosen: string[] = []
  const input = await openSelector(chosen)
  await act(async () => {
    press(input, 'Enter')
  })
  expect(chosen).toEqual([])
})

it('returns from the first result to the search box with ArrowUp', async () => {
  const input = await openSelector()
  await act(async () => {
    press(input, 'ArrowDown')
  })
  const first = document.querySelector('[role=menuitemradio]')
  expect(document.activeElement === first).toBe(true)
  await act(async () => {
    press(first, 'ArrowUp')
  })
  expect(document.activeElement === input).toBe(true)
})
