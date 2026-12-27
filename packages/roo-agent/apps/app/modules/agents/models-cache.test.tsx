/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

const SERVER = 'http://127.0.0.1:9'
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (_key: string, options?: { fallback?: unknown }) => ({
      getValue: async () => options?.fallback,
      setValue: async () => {},
      watch: () => () => {},
    }),
  },
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: SERVER, isLoading: false, error: null }),
}))

const { createRoot } = await import('react-dom/client')
const { QueryClientProvider } = await import('@tanstack/react-query')
const { createQueryClient } = await import('@/lib/query/query-client')
const { useAcpAgentModels, useUpdateAcpAgent } = await import('./agents.hooks')

let models: ReturnType<typeof useAcpAgentModels> | undefined
let updateAgent: ReturnType<typeof useUpdateAcpAgent> | undefined

function Probe({ enabled }: { enabled: boolean }) {
  models = useAcpAgentModels('a1', enabled)
  updateAgent = useUpdateAcpAgent()
  return null
}

const originalFetch = globalThis.fetch
let answer: (url: string, init?: RequestInit) => Response
let root: Root

beforeEach(() => {
  models = undefined
  updateAgent = undefined
  answer = () => Response.json({})
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    answer(String(input), init)) as typeof fetch
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
  globalThis.fetch = originalFetch
})

async function render(enabled: boolean, client = createQueryClient()) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Probe, { enabled }),
      ),
    )
  })
  await act(async () => Bun.sleep(20))
  return client
}

describe('agent model list caching', () => {
  it('does not keep a failed probe as the list, and fetches again on reopen', async () => {
    let calls = 0
    answer = (url) => {
      if (!url.includes('/agents/a1/models')) return Response.json({})
      calls++
      return calls === 1
        ? Response.json({
            models: [],
            error: { code: 'auth_required', message: 'Sign in to the agent' },
          })
        : Response.json({ models: [{ id: 'new-cli-model', name: 'New' }] })
    }
    const client = await render(true)
    expect(models?.error).toBeDefined()
    expect(models?.data).toBeUndefined()

    await render(false, client)
    await render(true, client)
    expect(calls).toBe(2)
    expect(models?.data?.models?.[0]?.id).toBe('new-cli-model')
    expect(JSON.stringify(dehydrate(client))).not.toContain('new-cli-model')
  })

  it('fetches new models after the agent is saved with a new command', async () => {
    let calls = 0
    answer = (url, init) => {
      if (url.includes('/agents/a1/models')) {
        calls++
        return Response.json({
          models: [
            { id: calls === 1 ? 'old-cli-model' : 'new-cli-model', name: 'M' },
          ],
        })
      }
      if (url.endsWith('/agents/a1') && init?.method === 'PUT') {
        return Response.json({ agent: { id: 'a1' } })
      }
      return Response.json({})
    }
    const client = await render(true)
    expect(models?.data?.models?.[0]?.id).toBe('old-cli-model')
    expect(JSON.stringify(dehydrate(client))).not.toContain('old-cli-model')

    await act(async () => {
      await updateAgent?.mutateAsync({
        agentId: 'a1',
        patch: { customConfig: { command: 'new-cli' } },
      })
    })
    await render(false, client)
    await render(true, client)
    expect(calls).toBe(2)
    expect(models?.data?.models?.[0]?.id).toBe('new-cli-model')
  })
})
