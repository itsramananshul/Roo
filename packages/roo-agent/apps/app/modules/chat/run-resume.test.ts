import { describe, expect, it } from 'bun:test'
import {
  isGoalContinuedMessage,
  isRunAbandonedMessage,
  isRunResumedMessage,
  isServerNote,
  isTurnContinuedMessage,
  resumedRequestOf,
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

  it('reads the request a resume note carries for a turn never saved', () => {
    expect(
      resumedRequestOf({
        role: 'user',
        metadata: { runResumed: true, request: 'book a table' },
      }),
    ).toBe('book a table')
    // Saved before the restart: the request is already in the history.
    expect(
      resumedRequestOf({ role: 'user', metadata: { runResumed: true } }),
    ).toBeUndefined()
    expect(
      resumedRequestOf({
        role: 'user',
        metadata: { turnContinued: true, request: 'book a table' },
      }),
    ).toBeUndefined()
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

  it('recognizes an automatic goal turn as a server note', () => {
    const note = { role: 'user', metadata: { goalContinued: true } }
    expect(isGoalContinuedMessage(note)).toBe(true)
    expect(isServerNote(note)).toBe(true)
    expect(isGoalContinuedMessage({ role: 'user', metadata: {} })).toBe(false)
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
