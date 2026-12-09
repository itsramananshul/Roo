import { z } from 'zod/v4'
import { boundedByBudget, startCallBudget } from './call-budget'
import {
  abortableDelay,
  defineTool,
  errorResult,
  textResult,
  throwIfAborted,
} from './framework'

// Default pause for for="time"; kept separate from the timeout so a large
// timeout can't balloon a no-value pause (a model that crams the duration
// into timeout still only pauses this long by default).
export const DEFAULT_PAUSE_MS = 2_000
// Waiting is this tool's explicit purpose, so nothing here imposes a time
// limit (the owner forbids cutting off agent work): a pause lasts as long as
// asked (#2701: never silently shortened), and a text/selector wait polls
// until it matches or the user presses Stop. Only a caller-supplied `timeout`
// ends a wait early, and then the result says matched: false.
//
// A client that abandons calls after a fixed ceiling (ToolContext.callBudgetMs,
// see call-budget.ts) gets a "still waiting" hand-back just before it, with
// the arguments that continue the same wait; the wait itself never gives up.
const POLL_MS = 300

export const wait = defineTool({
  name: 'wait',
  description:
    'Pause before continuing. Prefer acting directly and reading the diff; use wait only when there is no reliable UI signal yet. for="time" (default) pauses for value ms, never shortened (an explicit timeout caps it lower); "text" waits for a substring to appear; "selector" waits for a CSS selector to match. "text"/"selector" keep polling until they match or the user stops the task, unless you pass timeout; they return { matched: true }, or { matched: false } when your timeout ran out - they do not throw, so check matched before trusting the page is ready. If the result says still waiting (stillWaiting: true), call wait again with the arguments it gives to continue the same wait. value is optional; for "time" it defaults to 2000ms, so calling wait with just a page pauses ~2s.',
  input: z
    .object({
      page: z.number().int(),
      for: z
        .enum(['text', 'selector', 'time'])
        .default('time')
        .describe('What to wait for. Defaults to "time" (a fixed pause).'),
      value: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional. For for="time", ms to pause (default 2000). For "text"/"selector", the substring or CSS selector to wait for.',
        ),
      timeout: z
        .number()
        .optional()
        .describe(
          'Optional max wait in ms. For "text"/"selector" it ends polling with matched: false (default: no limit; the user can stop the task). For "time" it caps the pause from above (default: pause for value).',
        ),
    })
    .strict(),
  annotations: { title: 'Wait', readOnlyHint: true },
  handler: async (args, ctx) => {
    const value = args.value === undefined ? undefined : String(args.value)

    const budget = startCallBudget(ctx)

    if (args.for === 'time') {
      const resolved = resolveTimeWaitMs(value, args.timeout)
      if ('error' in resolved) return errorResult(resolved.error)
      const pauseMs = boundedByBudget(resolved.waitMs, budget) ?? 0
      await abortableDelay(pauseMs, ctx.signal)
      const remainingMs = resolved.waitMs - pauseMs
      if (remainingMs > 0) {
        const next = { page: args.page, for: 'time', value: remainingMs }
        return textResult(
          `still waiting: paused ${pauseMs}ms of ${resolved.waitMs}ms so far, before this client's per-call time limit. Call wait again with ${JSON.stringify(next)} to pause the remaining ${remainingMs}ms.`,
          { matched: false, stillWaiting: true, waitedMs: pauseMs, next },
        )
      }
      return textResult(`waited ${resolved.waitMs}ms`, {
        matched: true,
        waitedMs: resolved.waitMs,
      })
    }

    const timeout =
      args.timeout !== undefined &&
      Number.isFinite(args.timeout) &&
      args.timeout > 0
        ? Math.round(args.timeout)
        : undefined
    if (!value) {
      return errorResult(
        `wait: "value" is required for for="${args.for}" (the text or CSS selector to wait for). To just pause, use for="time".`,
      )
    }

    const { session } = await ctx.session.pages.getSession(args.page)
    const expression =
      args.for === 'text'
        ? `(document.body?.innerText ?? '').includes(${JSON.stringify(value)})`
        : `!!document.querySelector(${JSON.stringify(value)})`

    const startedAt = Date.now()
    const deadline =
      timeout === undefined ? Number.POSITIVE_INFINITY : startedAt + timeout
    while (Date.now() < deadline) {
      throwIfAborted(ctx.signal)
      const result = await session.Runtime.evaluate({
        expression,
        returnByValue: true,
      })
      if (result.result?.value === true) {
        return textResult(`matched (${args.for})`, { matched: true })
      }
      if (budget.expired()) {
        const next = {
          page: args.page,
          for: args.for,
          value,
          ...(timeout !== undefined && {
            timeout: Math.max(1, deadline - Date.now()),
          }),
        }
        return textResult(
          `still waiting for ${args.for} ${JSON.stringify(value)}: not matched yet after ${Date.now() - startedAt}ms, and this client ends a tool call soon. Call wait again with ${JSON.stringify(next)} to keep waiting.`,
          { matched: false, stillWaiting: true, next },
        )
      }
      await abortableDelay(
        boundedByBudget(
          Math.min(POLL_MS, Math.max(0, deadline - Date.now())),
          budget,
        ) ?? 0,
        ctx.signal,
      )
    }
    return textResult(
      `not matched within the ${timeout}ms timeout you set, waiting for ${args.for}`,
      { matched: false },
    )
  },
})

/**
 * Resolves a for="time" pause: the requested ms, optionally capped by an
 * explicit timeout. There is no ceiling; Stop ends a long pause.
 */
export function resolveTimeWaitMs(
  value: string | undefined,
  timeout?: number,
): { waitMs: number } | { error: string } {
  let waitMs = parseWaitMs(value, DEFAULT_PAUSE_MS)
  if (timeout !== undefined && Number.isFinite(timeout) && timeout >= 0) {
    waitMs = Math.min(waitMs, Math.round(timeout))
  }
  return { waitMs }
}

/** Parse a millisecond pause value, falling back to `fallback` for missing or invalid input. */
export function parseWaitMs(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined || value.trim() === '') return fallback
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < 0) return fallback
  return Math.round(ms)
}
