/**
 * @license
 * Copyright 2025 BrowserOS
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

export type GoalStatus = 'active' | 'complete' | 'blocked'

export interface GoalState {
  conversationId: string
  text: string
  status: GoalStatus
  /** What the agent said when it completed or was blocked. */
  message?: string
}

const states = new Map<string, GoalState>()

/** Text the run loop sends to resume an unfinished goal. */
export const GOAL_CONTINUE_MESSAGE =
  'Continue working on the goal. It is not complete yet. Take the next action now; do not summarise, plan, or ask for permission.'

export function getGoal(conversationId: string): GoalState | undefined {
  return states.get(conversationId)
}

export function activeGoal(conversationId: string): GoalState | undefined {
  const goal = states.get(conversationId)
  return goal?.status === 'active' ? goal : undefined
}

export function setGoal(conversationId: string, text: string): GoalState {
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
  void deleteGoalRow(conversationId)
}

export function finishGoal(
  conversationId: string,
  status: Exclude<GoalStatus, 'active'>,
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

/**
 * Tools that end a goal. Always registered so a goal set after the agent
 * session was created still has them; without an active goal they explain
 * themselves and change nothing.
 */
export function buildGoalToolSet(conversationId: string): ToolSet {
  const terminal = (
    status: Exclude<GoalStatus, 'active'>,
    text: string | undefined,
    message: string | undefined,
  ) => {
    if (!text) {
      return sentinel({ type: 'goal_ignored', reason: 'no goal is set' })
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
      execute: async (args) => {
        const goal = activeGoal(conversationId)
        return terminal('complete', goal?.text, args.summary)
      },
      toModelOutput: ({ output }) => ({
        type: 'text',
        value:
          (output as { content: { text?: string }[] }).content[0]?.text ?? '',
      }),
    }),
    goal_blocked: tool({
      description:
        'Call only when something the user alone can resolve stops a /goal (a login, CAPTCHA, 2FA, payment, or a real ambiguity). Say exactly what is needed. This ends the goal.',
      inputSchema: z.object({
        reason: z
          .string()
          .describe(
            'Exactly what the user has to do for the goal to continue.',
          ),
      }),
      execute: async (args) => {
        const goal = activeGoal(conversationId)
        return terminal('blocked', goal?.text, args.reason)
      },
      toModelOutput: ({ output }) => ({
        type: 'text',
        value:
          (output as { content: { text?: string }[] }).content[0]?.text ?? '',
      }),
    }),
  }
}

/**
 * ACP agents cannot call the goal tools, so they report the same outcome in
 * the text of their final message instead. This reads either marker.
 */
export function goalOutcomeFromText(
  text: string,
): { status: Exclude<GoalStatus, 'active'>; message: string } | undefined {
  const complete = text.match(/GOAL_COMPLETE:\s*([\s\S]*)/i)
  if (complete) {
    return { status: 'complete', message: complete[1]?.trim().slice(0, 2000) }
  }
  const blocked = text.match(/GOAL_BLOCKED:\s*([\s\S]*)/i)
  if (blocked) {
    return { status: 'blocked', message: blocked[1]?.trim().slice(0, 2000) }
  }
  return undefined
}
