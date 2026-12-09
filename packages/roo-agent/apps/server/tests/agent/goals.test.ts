/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import {
  activeGoal,
  clearGoal,
  finishGoal,
  getGoal,
  goalOutcomeFromText,
  pauseGoal,
  resumeGoal,
  setGoal,
} from '../../src/agent/goals'

describe('conversation goals', () => {
  it('becomes active when set and is no longer active once finished', () => {
    const id = 'goal-conversation-1'
    setGoal(id, 'export every invoice as PDF')

    expect(activeGoal(id)?.text).toBe('export every invoice as PDF')

    finishGoal(id, 'complete', '12 PDFs written to Downloads')

    expect(activeGoal(id)).toBeUndefined()
    expect(getGoal(id)).toMatchObject({
      status: 'complete',
      message: '12 PDFs written to Downloads',
    })
  })

  it('remembers a blocked outcome', () => {
    const id = 'goal-conversation-2'
    setGoal(id, 'book the flight')
    finishGoal(id, 'blocked', 'the card needs a 3-D Secure code')

    expect(getGoal(id)).toMatchObject({
      status: 'blocked',
      message: 'the card needs a 3-D Secure code',
    })
  })

  it('clears completely', () => {
    const id = 'goal-conversation-3'
    setGoal(id, 'x')
    clearGoal(id)
    expect(getGoal(id)).toBeUndefined()
  })

  it('reads another conversation independently', () => {
    setGoal('goal-a', 'task a')
    setGoal('goal-b', 'task b')
    expect(activeGoal('goal-a')?.text).toBe('task a')
    expect(activeGoal('goal-b')?.text).toBe('task b')
    clearGoal('goal-a')
    clearGoal('goal-b')
  })

  it('pauses an active goal and resumes it with the same text', () => {
    const id = 'goal-pause'
    setGoal(id, 'collect every listing')
    expect(pauseGoal(id)?.status).toBe('paused')
    // Paused is not active: the run loop must not re-enter it.
    expect(activeGoal(id)).toBeUndefined()
    expect(getGoal(id)?.text).toBe('collect every listing')
    expect(resumeGoal(id)?.status).toBe('active')
    expect(activeGoal(id)?.text).toBe('collect every listing')
    clearGoal(id)
  })

  it('does not pause a goal that already finished', () => {
    const id = 'goal-pause-finished'
    setGoal(id, 'x')
    finishGoal(id, 'complete')
    expect(pauseGoal(id)).toBeUndefined()
    expect(getGoal(id)?.status).toBe('complete')
    clearGoal(id)
  })

  it('reports a finished goal only when it was already active', () => {
    expect(finishGoal('goal-never-set', 'complete')).toBeUndefined()
  })
})

describe('goalOutcomeFromText', () => {
  it('reads the ACP completion marker', () => {
    expect(
      goalOutcomeFromText('done\nGOAL_COMPLETE: all 12 invoices downloaded'),
    ).toEqual({
      status: 'complete',
      message: 'all 12 invoices downloaded',
    })
  })

  it('reads the ACP blocked marker', () => {
    expect(
      goalOutcomeFromText('stuck\nGOAL_BLOCKED: needs the SMS code'),
    ).toEqual({ status: 'blocked', message: 'needs the SMS code' })
  })

  it('ignores ordinary text', () => {
    expect(goalOutcomeFromText('I have started the export')).toBeUndefined()
  })

  it('ignores a marker quoted early in a long message', () => {
    expect(
      goalOutcomeFromText(
        'I will write GOAL_COMPLETE: when done.\nStep 1.\nStep 2.\nStep 3.\nStep 4.',
      ),
    ).toBeUndefined()
  })

  it('ignores a marker that is not at the start of a line', () => {
    expect(
      goalOutcomeFromText('Remember to end with GOAL_COMPLETE: summary'),
    ).toBeUndefined()
  })

  it('accepts light markdown around a marker near the end', () => {
    expect(
      goalOutcomeFromText(
        'All set.\n**GOAL_COMPLETE:** exported 12 files\nThanks!',
      ),
    ).toEqual({ status: 'complete', message: 'exported 12 files\nThanks!' })
  })
})
