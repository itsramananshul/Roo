/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { createAgentPrepareStep } from '../../src/agent/ai-sdk-agent'
import {
  activeGoal,
  buildGoalToolSet,
  clearGoal,
  continueBlockedGoal,
  finishGoal,
  type GoalStep,
  getGoal,
  goalOutcomeFromText,
  pauseGoal,
  resumeGoal,
  setGoal,
} from '../../src/agent/goals'
import { ChatRequestSchema, GoalRequestSchema } from '../../src/api/types'

describe('conversation goals', () => {
  it('accepts a goal longer than 4000 characters', () => {
    const goal = 'x'.repeat(4001)
    expect(GoalRequestSchema.safeParse({ goal }).success).toBe(true)
    expect(
      ChatRequestSchema.safeParse({
        conversationId: '00000000-0000-4000-8000-000000000001',
        message: 'go',
        goal,
      }).success,
    ).toBe(true)
    expect(
      GoalRequestSchema.safeParse({ goal: 'x'.repeat(100_001) }).success,
    ).toBe(false)
  })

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

  it('continues a blocked goal on the user’s next message, not a finished one', () => {
    const id = 'goal-conversation-blocked-continue'
    setGoal(id, 'book the flight')
    finishGoal(id, 'blocked', 'log in please')
    expect(continueBlockedGoal(id)).toMatchObject({ status: 'active' })
    expect(activeGoal(id)?.text).toBe('book the flight')
    expect(getGoal(id)?.message).toBeUndefined()

    finishGoal(id, 'complete', 'done')
    expect(continueBlockedGoal(id)).toBeUndefined()
    expect(getGoal(id)?.status).toBe('complete')
    clearGoal(id)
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

describe('goal tools', () => {
  it('end only the goal the model step was given', async () => {
    const id = 'goal-replaced'
    const goalStep: GoalStep = {}
    const nextStep = createAgentPrepareStep({
      conversationId: id,
      instructions: '',
      instructionsForGoal: (goal) => goal,
      goalStep,
      prepareMessages: (messages) => messages,
      compact: ({ messages }) => ({ messages }),
    })
    const complete = (summary: string) =>
      buildGoalToolSet(id, goalStep).goal_complete?.execute?.(
        { summary },
        {} as never,
      )

    setGoal(id, 'A')
    await nextStep({ messages: [] } as never)
    setGoal(id, 'B')
    expect(JSON.stringify(await complete('A is done'))).toContain(
      'goal_ignored',
    )
    expect(getGoal(id)).toMatchObject({ text: 'B', status: 'active' })

    await nextStep({ messages: [] } as never)
    await complete('B is done')
    expect(getGoal(id)).toMatchObject({
      status: 'complete',
      message: 'B is done',
    })
    clearGoal(id)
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

  it('reads a marker followed by a longer list block', () => {
    const blocked = [
      'I got as far as the last page.',
      '',
      'GOAL_BLOCKED: I need these from you:',
      '- passport number',
      '- date of issue',
      '- home address',
      '- travel dates',
    ].join('\n')
    expect(goalOutcomeFromText(blocked)).toEqual({
      status: 'blocked',
      message:
        'I need these from you:\n- passport number\n- date of issue\n- home address\n- travel dates',
    })
    expect(
      goalOutcomeFromText(
        'GOAL_COMPLETE: Exported:\n- one\n- two\n- three\n- four',
      ),
    ).toEqual({
      status: 'complete',
      message: 'Exported:\n- one\n- two\n- three\n- four',
    })
  })

  it('reads a marker whose list block ends with a closing sentence', () => {
    const blocked = [
      'I got as far as the last page.',
      '',
      'GOAL_BLOCKED: I need these from you:',
      '- passport number',
      '- date of issue',
      '- home address',
      '- travel dates',
      '',
      'Please send them when you can.',
    ].join('\n')
    expect(goalOutcomeFromText(blocked)).toEqual({
      status: 'blocked',
      message:
        'I need these from you:\n- passport number\n- date of issue\n- home address\n- travel dates\n\nPlease send them when you can.',
    })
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

  it('tells a chat without a stored mode the same as one in Full access', () => {
    const told = (mode?: 'full' | 'auto') =>
      buildGoalToolSet('goal-mode', { startedAt: 0 } as never, mode)
        .goal_blocked?.description
    expect(told()).toBe(told('full'))
    expect(told()).not.toBe(told('auto'))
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
