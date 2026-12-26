import { parseHTML } from 'linkedom'
import type { ReactElement } from 'react'

/**
 * Lets tests drive a real dialog without a browser. Import it before React.
 *
 * A closing dialog stays on the page until its animation ends, and that end
 * never comes here, so a test can act on the dialog while it closes.
 */
const dom = parseHTML('<!doctype html><html><body></body></html>')

class IdleObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  Element: dom.Element,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
  CustomEvent: dom.CustomEvent,
  MutationObserver: dom.MutationObserver,
  ResizeObserver: IdleObserver,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  getComputedStyle: (element: Element) => ({
    get animationName() {
      return element.getAttribute('data-slot') === 'dialog-content'
        ? element.getAttribute('data-state')
        : 'none'
    },
    getPropertyValue: () => '',
  }),
  IS_REACT_ACT_ENVIRONMENT: true,
})
Object.assign(dom.HTMLElement.prototype, {
  scrollIntoView() {},
  scrollTo() {},
})
Object.assign(dom.document, { activeElement: dom.document.body })
Object.assign(dom.window, { getComputedStyle: globalThis.getComputedStyle })

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')

let root: ReturnType<typeof createRoot>

export async function showDialog(element: ReactElement) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(element))
}

export async function removeDialog() {
  await act(async () => root.unmount())
  document.body.replaceChildren()
}

export const dialogState = () =>
  document.querySelector('[role=dialog]')?.getAttribute('data-state')

type Handlers = Record<string, (event: unknown) => unknown>

/** What React listens to on an element. linkedom cannot type into a field. */
export function handlersOf(element: Element | null | undefined): Handlers {
  const key = Object.keys(element ?? {}).find((each) =>
    each.startsWith('__reactProps$'),
  )
  if (!element || !key) throw new Error('Not on the page')
  return (element as unknown as Record<string, Handlers>)[key]
}

export async function fill(name: string, value: string) {
  const field = document.querySelector(`input[name=${name}]`)
  await act(async () => {
    handlersOf(field).onChange({ target: { name, value }, type: 'change' })
  })
}

/**
 * Presses the dialog's submit button, which does nothing while disabled, and
 * gives a quick save the time to finish.
 */
export async function pressSubmit() {
  const button = document.querySelector('button[type=submit]')
  if (button?.hasAttribute('disabled')) return
  await act(async () => {
    handlersOf(document.querySelector('form')).onSubmit({})
    await new Promise((done) => setTimeout(done, 5))
  })
}
