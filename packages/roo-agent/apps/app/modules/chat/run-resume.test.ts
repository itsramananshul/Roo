import { describe, expect, it } from 'bun:test'
import {
  isRunAbandonedMessage,
  isRunResumedMessage,
  isTurnContinuedMessage,
} from './run-resume'

describe('run restart notes', () => {
  it('recognizes the note that resumed a run', () => {
    expect(
      isRunResumedMessage({ role: 'user', metadata: { runResumed: true } }),
    ).toBe(true)
    expect(isRunResumedMessage({ role: 'user' })).toBe(false)
    expect(
      isRunResumedMessage({
        role: 'assistant',
        metadata: { runResumed: true },
      }),
    ).toBe(false)
  })

  it('recognizes the note that continued a turn after a provider error', () => {
    expect(
      isTurnContinuedMessage({
        role: 'user',
        metadata: { turnContinued: true },
      }),
    ).toBe(true)
    expect(isTurnContinuedMessage({ role: 'user', metadata: {} })).toBe(false)
    expect(
      isRunResumedMessage({ role: 'user', metadata: { turnContinued: true } }),
    ).toBe(false)
  })

  it('recognizes the note left for an abandoned run', () => {
    expect(
      isRunAbandonedMessage({
        role: 'assistant',
        metadata: { runAbandoned: 'resume_limit' },
      }),
    ).toBe(true)
    expect(isRunAbandonedMessage({ role: 'assistant', metadata: null })).toBe(
      false,
    )
  })
})
