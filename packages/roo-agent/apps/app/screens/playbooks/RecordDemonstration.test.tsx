import { afterEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, createElement, type ReactNode } from 'react'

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
  IS_REACT_ACT_ENVIRONMENT: true,
})

const contents: Array<Record<string, unknown>> = []
const Wrap = ({ children }: { children?: ReactNode }) =>
  createElement('div', null, children)
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open === false ? null : createElement('div', null, children),
  DialogContent: ({
    children,
    ...props
  }: {
    children?: ReactNode
    className?: string
  }) => {
    contents.push(props)
    return createElement('div', null, children)
  },
  DialogDescription: Wrap,
  DialogFooter: Wrap,
  DialogHeader: Wrap,
  DialogTitle: Wrap,
}))

let activeResult: Record<string, unknown> = { data: null }

mock.module('@/modules/playbooks/demo-recording.hooks', () => ({
  listRecordableTabs: async () => [
    { id: 5, title: 'Example tab', url: 'https://app.example' },
  ],
  useActiveDemoRecording: () => activeResult,
  useDemoRecordingSteps: () => ({ data: [], error: null }),
  useSaveDemonstration: () => ({
    isPending: false,
    error: null,
    mutate: () => {},
  }),
  useStartDemoRecording: () => ({
    isPending: false,
    error: null,
    mutate: (
      _tabId: number,
      options?: { onSuccess?: (value: { recordingId: string }) => void },
    ) => options?.onSuccess?.({ recordingId: 'rec-1' }),
  }),
  useStopDemoRecording: () => ({
    isPending: false,
    error: null,
    mutate: (
      _id: string,
      options?: { onSuccess?: (value: { steps: unknown[] }) => void },
    ) => options?.onSuccess?.({ steps: [] }),
  }),
}))

const { createRoot } = await import('react-dom/client')
const { RecordDemonstration } = await import('./RecordDemonstration')

afterEach(() => {
  document.body.innerHTML = ''
  contents.length = 0
  activeResult = { data: null }
})

const click = (text: string) => {
  const button = [...document.querySelectorAll('button')].find((each) =>
    each.textContent?.includes(text),
  )
  if (!button) throw new Error(`No button ${text}`)
  button.dispatchEvent(new window.Event('click', { bubbles: true }))
}

it('keeps the review dialog open when clicked beside or escaped', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host as unknown as Element)
  await act(async () => root.render(createElement(RecordDemonstration)))

  await act(async () => click('Record'))
  await act(async () => click('Start recording'))
  await act(async () => click('Stop'))

  const review = contents.find((props) =>
    String(props.className ?? '').includes('sm:max-w-2xl'),
  )
  const onInteractOutside = review?.onInteractOutside as
    | ((event: unknown) => void)
    | undefined
  const onEscapeKeyDown = review?.onEscapeKeyDown as
    | ((event: unknown) => void)
    | undefined
  if (!onInteractOutside || !onEscapeKeyDown) throw new Error('No handlers')
  const preventOutside = mock(() => {})
  onInteractOutside({ preventDefault: preventOutside })
  expect(preventOutside).toHaveBeenCalled()
  const preventEscape = mock(() => {})
  onEscapeKeyDown({ preventDefault: preventEscape })
  expect(preventEscape).toHaveBeenCalled()
  await act(async () => root.unmount())
})

it('tells screen readers which tab is chosen to record', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host as unknown as Element)
  await act(async () => root.render(createElement(RecordDemonstration)))

  await act(async () => click('Record'))
  const tab = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Example tab'),
  )
  expect(tab?.getAttribute('aria-pressed')).toBe('true')
  await act(async () => root.unmount())
})

it('does not restore a cached recording when its check failed', async () => {
  activeResult = {
    data: {
      recordingId: 'rec-old',
      tabId: 5,
      startedAt: 1,
      startUrl: 'https://app.example/',
      steps: [],
    },
    isFetching: false,
    isFetchedAfterMount: true,
    isError: true,
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host as unknown as Element)
  await act(async () => root.render(createElement(RecordDemonstration)))

  expect(document.body.textContent).not.toContain('Recording in')
  expect(
    [...document.querySelectorAll('button')].some((button) =>
      button.textContent?.includes('Record'),
    ),
  ).toBe(true)
  await act(async () => root.unmount())
})
