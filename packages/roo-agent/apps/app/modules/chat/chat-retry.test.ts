/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { runRetryLastTurn } from './chat-retry'

function deferred() {
  let resolve!: (value: 'show-run' | 'resend') => void
  const promise = new Promise<'show-run' | 'resend'>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('runRetryLastTurn', () => {
  it('clears the error immediately on the resend branch', async () => {
    const action = deferred()
    const events: string[] = []
    const run = runRetryLastTurn({
      conversation: 'c1',
      lastUserMessageId: 'm1',
      retryAction: () => {
        events.push('retryAction')
        return action.promise
      },
      clearError: () => events.push('clearError'),
      isSameConversation: () => true,
      resend: async () => {
        events.push('resend')
      },
      showRun: async () => {
        events.push('showRun')
      },
    })

    expect(events).toEqual(['clearError', 'retryAction'])
    action.resolve('resend')
    await run
    expect(events).toEqual(['clearError', 'retryAction', 'resend'])
  })

  it('clears the error immediately on the show-run branch', async () => {
    const action = deferred()
    const events: string[] = []
    const run = runRetryLastTurn({
      conversation: 'c1',
      lastUserMessageId: 'm1',
      retryAction: () => {
        events.push('retryAction')
        return action.promise
      },
      clearError: () => events.push('clearError'),
      isSameConversation: () => true,
      resend: async () => {
        events.push('resend')
      },
      showRun: async (conversation) => {
        events.push(`showRun:${conversation}`)
      },
    })

    expect(events).toEqual(['clearError', 'retryAction'])
    action.resolve('show-run')
    await run
    expect(events).toEqual(['clearError', 'retryAction', 'showRun:c1'])
  })

  it('clears the error even when the retry action fails', async () => {
    let cleared = false
    await expect(
      runRetryLastTurn({
        conversation: 'c1',
        lastUserMessageId: undefined,
        retryAction: async () => {
          throw new Error('network')
        },
        clearError: () => {
          cleared = true
        },
        isSameConversation: () => true,
        resend: async () => {},
        showRun: async () => {},
      }),
    ).rejects.toThrow('network')
    expect(cleared).toBe(true)
  })
})
