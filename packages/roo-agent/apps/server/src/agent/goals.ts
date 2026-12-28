/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Standing conversation goals (`/goal`).
 *
 * The in-memory map is the source of truth for a live turn: a goal tool runs
 * synchronously inside the agent loop and has to flip the terminal flag that
 * the run loop reads, without awaiting SQLite. The table is a write-through
 * mirror so a goal survives a restart.
 */

import { type ToolSet, tool } from 'ai'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../lib/db'
import { conversationGoals } from '../lib/db/schema'
import { logger } from '../lib/logger'

/**
 * `paused` is set when the user stops a run that was working on the goal. It
 * keeps the goal (and its banner) without letting the next, possibly
 * unrelated, message re-enter the goal loop; resuming sets it active again.
 */
export type GoalStatus = 'active' | 'paused' | 'complete' | 'blocked'

export interface GoalState {
  conversationId: string
  text: string
  status: GoalStatus
  /** What the agent said when it completed or was blocked. */
  message?: string
}

const states = new Map<string, GoalState>()
/** Incognito conversations: their goals live in memory only. */
const unsaved = new Set<string>()

/** Text the run loop sends to resume an unfinished goal. */
export const GOAL_CONTINUE_MESSAGE =
  'Continue working on the goal. It is not complete yet. Take the next action now; do not summarise, plan, or ask for permission.'

/** Goal rule for Manual mode, where the run waits for the user's answer. */
export const GOAL_MANUAL_RULE =
  'Manual mode still applies while you work on this goal: when the next action needs the user’s go-ahead, say what you will do, ask, and end your turn there. The goal stays active and their answer continues it, so waiting for a go-ahead does not make the goal blocked.'

export function getGoal(conversationId: string): GoalState | undefined {
  return states.get(conversationId)
}

export function activeGoal(conversationId: string): GoalState | undefined {
  const goal = states.get(conversationId)
  return goal?.status === 'active' ? goal : undefined
}

export function setGoal(
  conversationId: string,
  text: string,
  options: { persist?: boolean } = {},
): GoalState {
  if (options.persist === false) unsaved.add(conversationId)
  const goal: GoalState = {
    conversationId,
    text,
    status: 'active',
  }
  states.set(conversationId, goal)
  void persistGoal(goal)
  return goal
}

export function clearGoal(conversationId: string): void {
  states.delete(conversationId)
  unsaved.delete(conversationId)
  void deleteGoalRow(conversationId)
}

/**
 * Pauses an active goal, so it does not go on with the next message. Returns
 * the paused goal, or undefined when there was no active goal.
 */
export function pauseGoal(conversationId: string): GoalState | undefined {
  return pauseIf(conversationId, ['active'])
}

/**
 * The user pressed Stop, an explicit "not now": a goal that waits for them is
 * paused too, as their next message would go on with it.
 */
export function pauseStoppedGoal(
  conversationId: string,
): GoalState | undefined {
  return pauseIf(conversationId, ['active', 'blocked'])
}

function pauseIf(
  conversationId: string,
  statuses: readonly GoalStatus[],
): GoalState | undefined {
  const goal = states.get(conversationId)
  if (!goal || !statuses.includes(goal.status)) return undefined
  const next: GoalState = { ...goal, status: 'paused', message: undefined }
  states.set(conversationId, next)
  void persistGoal(next)
  return next
}

/** Makes a paused (or finished) goal active again with the same text. */
export function resumeGoal(conversationId: string): GoalState | undefined {
  const goal = states.get(conversationId)
  if (!goal) return undefined
  return setGoal(conversationId, goal.text)
}

/** The user's next message continues a goal that was blocked on them. */
export function continueBlockedGoal(
  conversationId: string,
): GoalState | undefined {
  const goal = states.get(conversationId)
  if (goal?.status !== 'blocked') return undefined
  return resumeGoal(conversationId)
}

export function finishGoal(
  conversationId: string,
  status: Exclude<GoalStatus, 'active' | 'paused'>,
  message?: string,
): GoalState | undefined {
  const goal = states.get(conversationId)
  if (!goal) return undefined
  const next: GoalState = { ...goal, status, message }
  states.set(conversationId, next)
  void persistGoal(next)
  return next
}

/** Loads a goal from SQLite the first time a conversation is resumed. */
export async function hydrateGoal(
  conversationId: string,
): Promise<GoalState | undefined> {
  const cached = states.get(conversationId)
  if (cached) return cached
  try {
    const rows = await getDb()
      .select()
      .from(conversationGoals)
      .where(eq(conversationGoals.conversationId, conversationId))
      .limit(1)
    // Set or loaded meanwhile: a turn may already work on that one.
    const newer = states.get(conversationId)
    if (newer) return newer
    const row = rows[0]
    if (!row) return undefined
    const goal: GoalState = {
      conversationId: row.conversationId,
      text: row.goalText,
      status: row.status,
      message: row.message ?? undefined,
    }
    states.set(conversationId, goal)
    return goal
  } catch (error) {
    logger.debug('Goal hydrate failed', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

async function persistGoal(goal: GoalState): Promise<void> {
  if (unsaved.has(goal.conversationId)) return
  try {
    const now = Date.now()
    await getDb()
      .insert(conversationGoals)
      .values({
        conversationId: goal.conversationId,
        goalText: goal.text,
        status: goal.status,
        message: goal.message ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: conversationGoals.conversationId,
        set: {
          goalText: goal.text,
          status: goal.status,
          message: goal.message ?? null,
          updatedAt: now,
        },
      })
  } catch (error) {
    logger.warn('Goal persist failed', {
      conversationId: goal.conversationId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function deleteGoalRow(conversationId: string): Promise<void> {
  try {
    await getDb()
      .delete(conversationGoals)
      .where(eq(conversationGoals.conversationId, conversationId))
  } catch (error) {
    logger.warn('Goal delete failed', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function sentinel(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError: false,
  }
}

/** The goal the current model step was given, or none. */
export interface GoalStep {
  goal?: GoalState
}

/**
 * Tools that end a goal. Always registered so a goal set after the agent
 * session was created still has them; without an active goal they explain
 * themselves and change nothing. Neither do they end a goal that `step` was
 * not given: the user may set a new one while the model still finishes the old.
 */
export function buildGoalToolSet(
  conversationId: string,
  step: GoalStep,
  accessMode?: 'auto' | 'manual' | 'full',
): ToolSet {
  const terminal = (
    status: Exclude<GoalStatus, 'active' | 'paused'>,
    message: string | undefined,
  ) => {
    const goal = activeGoal(conversationId)
    if (!goal) {
      return sentinel({ type: 'goal_ignored', reason: 'no goal is set' })
    }
    if (goal !== step.goal) {
      return sentinel({
        type: 'goal_ignored',
        reason: 'the user has set a new goal, which is not finished yet',
      })
    }
    finishGoal(conversationId, status, message)
    return sentinel({ type: 'goal_finished', status, message })
  }

  return {
    goal_complete: tool({
      description:
        'Call only when a goal set with /goal has actually been achieved and verified. This ends the goal. Do not call it for partial work or progress updates.',
      inputSchema: z.object({
        summary: z
          .string()
          .describe('One or two lines describing the verified outcome.'),
      }),
      execute: async (args) => terminal('complete', args.summary),
      toModelOutput: ({ output }) => ({
        type: 'text',
        value:
          (output as { content: { text?: string }[] }).content[0]?.text ?? '',
      }),
    }),
    goal_blocked: tool({
      description:
        (accessMode ?? 'full') === 'full'
          ? 'Call only when something the user alone can resolve stops a /goal (a login, CAPTCHA, 2FA, or payment details). Say exactly what is needed. This ends the goal.'
          : 'Call only when something the user alone can resolve stops a /goal (a login, CAPTCHA, 2FA, payment, or a real ambiguity). Say exactly what is needed. This ends the goal.',
      inputSchema: z.object({
        reason: z
          .string()
          .describe(
            'Exactly what the user has to do for the goal to continue.',
          ),
      }),
      execute: async (args) => terminal('blocked', args.reason),
      toModelOutput: ({ output }) => ({
        type: 'text',
        value:
          (output as { content: { text?: string }[] }).content[0]?.text ?? '',
      }),
    }),
  }
}

/**
 * How many non-empty lines may follow the marker line. The instruction asks the
 * agent to *end* its message with the marker; a little slack allows a trailing
 * sign-off or a wrapped reason, but a marker quoted early in a long message
 * ("I will write GOAL_COMPLETE: when done") is not an outcome.
 */
const MAX_LINES_AFTER_GOAL_MARKER = 3
/** A bullet, numbered item or indented line of the marker's own list block. */
const GOAL_BLOCK_LINE = /^(?:[-*+•·]|\d+[.)])\s+\S|^\s+\S/

const GOAL_MARKER_LINE =
  /^[\s>*_`#-]*GOAL_(COMPLETE|BLOCKED)[*_`]*\s*:[*_`]*\s*(.*)$/i

/**
 * ACP agents cannot call the goal tools, so they report the same outcome in
 * the text of their final message instead. This reads either marker, but only
 * at the start of a line near the end of the message.
 */
export function goalOutcomeFromText(
  text: string,
):
  | { status: Exclude<GoalStatus, 'active' | 'paused'>; message: string }
  | undefined {
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = GOAL_MARKER_LINE.exec(lines[index] ?? '')
    if (!match) continue
    const rest = lines.slice(index + 1)
    const nonEmpty = rest.filter((line) => line.trim())
    if (
      nonEmpty.length > MAX_LINES_AFTER_GOAL_MARKER &&
      !(nonEmpty[0] && GOAL_BLOCK_LINE.test(nonEmpty[0]))
    ) {
      return undefined
    }
    const message = [match[2] ?? '', ...rest].join('\n').trim().slice(0, 2000)
    return {
      status: match[1]?.toUpperCase() === 'BLOCKED' ? 'blocked' : 'complete',
      message,
    }
  }
  return undefined
}
