import { afterEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act } from 'react'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window,
  document,
  Node: window.Node,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  HTMLIFrameElement: window.HTMLIFrameElement ?? class {},
  MutationObserver: class {
    observe() {}
    disconnect() {}
  },
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/modules/agents/agents.hooks', () => ({
  useWorkingAgentIds: () => [],
}))
mock.module('@/modules/schedules/schedules.hooks', () => ({
  useScheduledJobsQuery: () => ({ data: [] }),
}))

const { createRoot } = await import('react-dom/client')
const { DeleteTargetDialog } = await import('./DeleteTargetDialog')

afterEach(() => {
  document.body.innerHTML = ''
})

// With the real dialog parts: they hand their style and their name for screen
// readers to the element inside, which has to take both.
it('styles its text as a description and is described by it', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host as unknown as Element)
  await act(async () =>
    root.render(
      <DeleteTargetDialog
        target={{ kind: 'acp', id: 'a1', name: 'Made-up agent' }}
        nextDefault={undefined}
        open
        onOpenChange={() => {}}
        onConfirm={() => {}}
        onClosed={() => {}}
      />,
    ),
  )

  const describedBy = document
    .querySelector('[role=alertdialog]')
    ?.getAttribute('aria-describedby')
  const description = document.getElementById(describedBy ?? 'none')
  expect(description?.textContent).toContain('delete "Made-up agent"?')
  const classes = description?.getAttribute('class')?.split(' ')
  expect(classes).toContain('text-muted-foreground')
  expect(classes).toContain('text-sm')
  await act(async () => root.unmount())
})
