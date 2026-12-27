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
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: 'http://agent.test' }),
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { usePointAt } = await import('./point-at.hooks')

let root: ReturnType<typeof createRoot>
let hook: ReturnType<typeof usePointAt>
let releaseStart: (response: Response) => void = () => {}
const calls: Array<{ url: string; method: string }> = []
const originalFetch = globalThis.fetch

function Harness() {
  hook = usePointAt()
  return null
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

beforeEach(async () => {
  calls.length = 0
  releaseStart = () => {}
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ url, method })
    if (url.endsWith('/point/start')) {
      await new Promise<void>((resolve) => {
        releaseStart = (response) => {
          pendingStart = response
          resolve()
        }
      })
      return pendingStart
    }
    if (url.endsWith('/cancel')) {
      return jsonResponse({ pickId: 'pick-1', status: 'cancelled' })
    }
    return jsonResponse({ error: 'That pick is not running.' }, 404)
  }) as typeof fetch
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(Harness)))
})

let pendingStart: Response = jsonResponse({})

afterEach(async () => {
  globalThis.fetch = originalFetch
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('usePointAt', () => {
  it('a second press while starting cancels the first without an error', async () => {
    let first!: Promise<{ status: string }>
    let second!: Promise<{ status: string }>
    await act(async () => {
      first = hook.point(7)
      await Promise.resolve()
      second = hook.point(7)
      await expect(second).resolves.toEqual({ status: 'cancelled' })
    })
    expect(
      calls.filter((call) => call.url.endsWith('/point/start')),
    ).toHaveLength(1)
    expect(hook.pointing).toBe(false)

    releaseStart(jsonResponse({ pickId: 'pick-1', tabId: 7 }, 201))
    await act(async () => {
      await expect(first).resolves.toEqual({ status: 'cancelled' })
    })
    expect(
      calls.some(
        (call) =>
          call.method === 'POST' && call.url.endsWith('/point/pick-1/cancel'),
      ),
    ).toBe(true)
    expect(hook.pointing).toBe(false)
  })
})
