/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Escalation for repeated browser-tool failures within one conversation run.
 *
 * A model that retries the identical failing call (same tool, same page, same
 * element) burns turns without learning anything. This effect counts failures
 * per run and, once a call has failed repeatedly, appends a short instruction
 * to change strategy. It never blocks a call: the hint rides on the failed
 * result, and both the native agent and ACP agents see it because both reach
 * the browser through this one dispatch path.
 */

import type { BrowserToolEffect } from '../browser-tool-dispatch'

export const FAILURE_STREAK_LIMITS = {
  /** Failures of the same call (tool + target) before the hint appears. */
  SAME_CALL: 2,
  /** Consecutive failed calls of any kind before the broader hint appears. */
  ANY_CALL: 4,
  /** Runs remembered; older runs are forgotten first. */
  MAX_RUNS: 64,
  /** Distinct failing calls remembered per run. */
  MAX_KEYS_PER_RUN: 64,
} as const

interface RunStreaks {
  /** Failures per call key since that call last succeeded. */
  byKey: Map<string, number>
  /** Failed calls in a row, reset by any success. */
  consecutive: number
}

export interface FailureStreak {
  sameCall: number
  consecutive: number
}

/** Bounded per-run failure counters. One process-wide instance is enough. */
export class FailureStreaks {
  private readonly runs = new Map<string, RunStreaks>()

  record(runId: string, key: string, failed: boolean): FailureStreak {
    let run = this.runs.get(runId)
    if (run) {
      // Refresh recency so an active run is never the one evicted.
      this.runs.delete(runId)
    } else {
      run = { byKey: new Map(), consecutive: 0 }
    }
    this.runs.set(runId, run)
    while (this.runs.size > FAILURE_STREAK_LIMITS.MAX_RUNS) {
      const oldest = this.runs.keys().next().value
      if (oldest === undefined) break
      this.runs.delete(oldest)
    }

    if (!failed) {
      run.byKey.delete(key)
      run.consecutive = 0
      return { sameCall: 0, consecutive: 0 }
    }
    const sameCall = (run.byKey.get(key) ?? 0) + 1
    run.byKey.delete(key)
    run.byKey.set(key, sameCall)
    while (run.byKey.size > FAILURE_STREAK_LIMITS.MAX_KEYS_PER_RUN) {
      const oldest = run.byKey.keys().next().value
      if (oldest === undefined) break
      run.byKey.delete(oldest)
    }
    run.consecutive += 1
    return { sameCall, consecutive: run.consecutive }
  }
}

const TARGET_ARGS = [
  'ref',
  'mark',
  'targetRef',
  'selector',
  'url',
  'query',
  'x',
  'y',
] as const

/**
 * Identifies "the same call" for counting: the tool, the page, the action
 * kind, and whatever names the target. Free text such as typed values is left
 * out, so retyping a different value into the same field still counts.
 */
export function failureKey(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const parts = [toolName]
  if (typeof args.page === 'number') parts.push(`page=${args.page}`)
  for (const name of ['kind', 'action'] as const) {
    if (typeof args[name] === 'string') parts.push(`${name}=${args[name]}`)
  }
  for (const name of TARGET_ARGS) {
    const value = args[name]
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(`${name}=${String(value).slice(0, 200)}`)
    }
  }
  return parts.join(' ')
}

export function escalationHint(
  toolName: string,
  streak: FailureStreak,
): string | undefined {
  if (streak.sameCall >= FAILURE_STREAK_LIMITS.SAME_CALL) {
    return `[Recovery] This same ${toolName} call has now failed ${streak.sameCall} times. Do not repeat it. Switch strategy: take a fresh snapshot or use find, target a different element, use the keyboard (act kind=press), scroll, navigate directly to a URL, or use another tool. Ask the user only if something only they can provide blocks you (login, 2FA, CAPTCHA, payment details, missing information, or a decision).`
  }
  if (streak.consecutive >= FAILURE_STREAK_LIMITS.ANY_CALL) {
    return `[Recovery] ${streak.consecutive} browser calls in a row have failed. Step back and re-observe (snapshot or screenshot), then try a different route to the goal instead of variations of the same call. Ask the user only if something only they can provide blocks you.`
  }
  return undefined
}

const streaks = new FailureStreaks()

export const applyFailureStreaks: BrowserToolEffect = ({ call, result }) => {
  if (!call.run) return
  const streak = streaks.record(
    call.run.runId,
    failureKey(call.tool.name, call.args),
    result.isError === true,
  )
  if (!result.isError) return
  const hint = escalationHint(call.tool.name, streak)
  if (!hint) return
  return {
    ...result,
    content: [...result.content, { type: 'text', text: hint }],
  }
}
