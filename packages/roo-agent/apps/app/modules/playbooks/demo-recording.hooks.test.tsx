import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { dehydrate } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://127.0.0.1:9',
    isLoading: false,
    error: null,
  }),
}))

const { createRoot } = await import('react-dom/client')
const { QueryClientProvider } = await import('@tanstack/react-query')
const { createQueryClient } = await import('@/lib/query/query-client')
const { useActiveDemoRecording, useDemoRecordingSteps } = await import(
  './demo-recording.hooks'
)

function Probe() {
  useActiveDemoRecording()
  useDemoRecordingSteps('rec-1')
  return null
}

const originalFetch = globalThis.fetch
let root: Root

beforeEach(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/demo-recording/active')) {
      return Response.json({
        recordingId: 'rec-1',
        tabId: 5,
        startedAt: 1,
        startUrl: 'https://app.example/',
        steps: [],
      })
    }
    if (url.endsWith('/demo-recording/rec-1')) {
      return Response.json({
        steps: [
          {
            label: 'Type my private note',
            action: { kind: 'press', key: 'Enter' },
          },
        ],
      })
    }
    return Response.json({})
  }) as typeof fetch
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
  globalThis.fetch = originalFetch
})

it('does not save a running recording to the cache on disk', async () => {
  const client = createQueryClient()
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(Probe)),
    )
  })
  await act(async () => Bun.sleep(20))

  const saved = JSON.stringify(dehydrate(client))
  expect(saved).not.toContain('rec-1')
  expect(saved).not.toContain('Type my private note')
})
