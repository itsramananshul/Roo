/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

type Watcher = (value: unknown, old: unknown) => void
const store = new Map<string, unknown>()
const watchers = new Map<string, Set<Watcher>>()
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options?: { fallback?: unknown }) => ({
      getValue: async () =>
        structuredClone(
          store.has(key) ? store.get(key) : (options?.fallback ?? null),
        ),
      setValue: async (value: unknown) => {
        const old = store.get(key)
        store.set(key, structuredClone(value))
        for (const watcher of watchers.get(key) ?? []) {
          watcher(structuredClone(value), structuredClone(old))
        }
      },
      watch: (watcher: Watcher) => {
        const set = watchers.get(key) ?? new Set<Watcher>()
        set.add(watcher)
        watchers.set(key, set)
        return () => set.delete(watcher)
      },
    }),
  },
}))
mock.module('./ask-user.api', () => ({
  listPendingQuestions: async () => [],
  answerQuestion: async () => {},
}))

const { createRoot } = await import('react-dom/client')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { usePendingQuestions } = await import('./ask-user.hooks')
const { pendingQuestionsStorage } = await import('./pending-questions.storage')

type Pending = ReturnType<typeof usePendingQuestions>
let pending: Pending | undefined
function Probe() {
  pending = usePendingQuestions(false)
  return null
}

let root: Root

beforeEach(() => {
  store.clear()
  watchers.clear()
  pending = undefined
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

describe('questions from the background stream', () => {
  it('shows a question from an outside agent and drops it when answered elsewhere', async () => {
    const client = new QueryClient()
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client }, createElement(Probe)),
      )
    })
    await act(async () => Bun.sleep(20))
    expect(pending?.data).toEqual([])

    const question = {
      id: 'q-outside',
      kind: 'question' as const,
      question: 'Answer me from outside',
      choices: [],
      createdAt: 1,
    }
    await act(async () => {
      await pendingQuestionsStorage().setValue([question])
      await Bun.sleep(10)
    })
    expect(pending?.data).toEqual([question])

    await act(async () => {
      await pendingQuestionsStorage().setValue([])
      await Bun.sleep(10)
    })
    expect(pending?.data).toEqual([])
  })
})
