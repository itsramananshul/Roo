import type { ToolContext } from './framework'

/**
 * Per-call time budget for browser tools that can run long.
 *
 * Some MCP clients abandon a tool call after a ceiling Roo cannot raise
 * (Codex kills a call after 300 s; see the server's
 * lib/agents/acp/mcp-tool-timeouts.ts). The server passes the client's
 * ceiling minus a margin as `ToolContext.callBudgetMs`. A long tool (`crawl`,
 * `wait`, `download`, `downloads` wait) checks this budget and, before it
 * runs out, returns its progress so far plus a handle the agent calls again
 * to continue. Nothing is cancelled or lost at that point: the work is
 * resumable, so the budget is a hand-back point, not a give-up limit.
 *
 * Without a budget (native agents, Claude Code, OpenCode with a lifted
 * ceiling) every method reports "no limit" and the tool runs to completion
 * or until the user presses Stop.
 */
export interface CallBudget {
  /** Milliseconds left before the hand-back point; undefined when unbounded. */
  remainingMs(): number | undefined
  /** True once the hand-back point has passed. */
  expired(): boolean
}

/** Largest delay a JavaScript timer accepts (2^31 - 1 ms). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

export function startCallBudget(
  ctx: Pick<ToolContext, 'callBudgetMs'>,
  now: () => number = Date.now,
): CallBudget {
  const budget = ctx.callBudgetMs
  if (budget === undefined || !Number.isFinite(budget) || budget <= 0) {
    return { remainingMs: () => undefined, expired: () => false }
  }
  const deadline = now() + budget
  return {
    remainingMs: () => Math.max(0, deadline - now()),
    expired: () => now() >= deadline,
  }
}

/** The smaller of a wait and the remaining budget, as a timer-safe delay. */
export function boundedByBudget(
  waitMs: number | undefined,
  budget: CallBudget,
): number | undefined {
  const remaining = budget.remainingMs()
  const candidates = [waitMs, remaining].filter(
    (value): value is number => value !== undefined,
  )
  if (candidates.length === 0) return undefined
  return Math.min(Math.max(0, Math.min(...candidates)), MAX_TIMER_DELAY_MS)
}
