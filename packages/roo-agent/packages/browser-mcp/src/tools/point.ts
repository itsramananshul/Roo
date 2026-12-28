import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { pageMarksKey } from './marks-store'
import { MAX_PROMPT_CHARS, type PickOutcome, pickElement } from './point-picker'
import { otherAgentRefusal, pageHeldByOther } from './tab-guard'

export {
  type PickedElement,
  type PickOutcome,
  pickElement,
} from './point-picker'

/** One pick the agent is waiting on per page, kept across `wait` calls. */
interface PendingPick {
  promise: Promise<PickOutcome>
  abort: AbortController
  /** Follows the Stop of each run that waits on it; the same one counts once. */
  onStop: () => void
}
const pendingPicks = new Map<string, PendingPick>()

/** Takes the picker off a page, when it is still up. */
export function cancelPick(session: BrowserSession, pageId: number): void {
  const key = pageMarksKey(session, pageId)
  pendingPicks.get(key)?.abort.abort()
  pendingPicks.delete(key)
}

/** Margin under the client's call budget for returning "still waiting". */
const BUDGET_MARGIN_MS = 5_000
const MIN_WAIT_MS = 1_000
/**
 * Even without a client call budget, a pick checks back with the agent this
 * often: the user may have stepped away, and a pick nobody makes used to hold
 * the agent until it was stopped. The picker stays up; point action=wait
 * keeps waiting on it.
 */
export const POINT_CHECK_IN_MS = 120_000
/** Overridable in tests only. */
export const pointTiming = { checkInMs: POINT_CHECK_IN_MS }

type WaitResult = { done: true; outcome: PickOutcome } | { done: false }

async function waitWithin(
  pick: PendingPick,
  budgetMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<WaitResult> {
  const waits: Array<Promise<WaitResult>> = [
    pick.promise.then((outcome) => ({ done: true as const, outcome })),
  ]
  let timer: ReturnType<typeof setTimeout> | undefined
  if (budgetMs !== undefined && Number.isFinite(budgetMs)) {
    const ms = Math.max(MIN_WAIT_MS, budgetMs - BUDGET_MARGIN_MS)
    waits.push(
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), ms)
      }),
    )
  }
  // The agent's Stop cancels the picker too.
  const onAbort = () => pick.abort.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race(waits)
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export const point = defineTool({
  name: 'point',
  description:
    'Ask the user to point at something on the page: the tab shows a banner with your prompt and the browser\'s element picker; the user clicks the element they mean (the click is not passed to the page) or presses Esc. Returns its ref, role, name and a screenshot crop. Use it when the user says "this", "that button" or "fix this" and you cannot tell which element they mean. The tab is brought to the front so they see it. To confirm a guess instead, use highlight on the ref and ask. If the result says it is still waiting, call point action=wait.',
  fullAccessDescription:
    "Let the user click an element on the page. In Full access use it only when they said they want to show you one; otherwise pick the most likely element yourself and go on. The tab shows a banner with your prompt and the browser's element picker; the click is not passed to the page, and Esc cancels. Returns the element's ref, role, name and a screenshot crop. If the result says it is still waiting, call point action=wait.",
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['ask', 'wait', 'cancel']).default('ask'),
      prompt: z
        .string()
        .max(MAX_PROMPT_CHARS)
        .optional()
        .describe(
          'What to click, shown on the page, e.g. "the chart that looks wrong".',
        ),
    })
    .strict(),
  annotations: { title: 'Ask the user to point', readOnlyHint: true },
  handler: async (args, ctx, response) => {
    // point is read-only (it changes nothing in the page), so the drive guard
    // does not see it; but it raises the tab and puts a picker on it, which
    // must never happen to a tab another agent is working in.
    if (pageHeldByOther(ctx.session, ctx.caller, args.page)) {
      return errorResult(otherAgentRefusal(ctx.session, 'point', args.page))
    }
    const key = pageMarksKey(ctx.session, args.page)
    const existing = pendingPicks.get(key)
    if (args.action === 'cancel') {
      cancelPick(ctx.session, args.page)
      return textResult('Stopped asking the user to point.', {
        page: args.page,
        status: 'cancelled',
      })
    }
    let pick = existing
    if (args.action === 'ask') {
      if (existing) {
        return errorResult(
          'point: already waiting for the user to point on this page; call point action=wait, or action=cancel first.',
        )
      }
      // The user has to see the tab to click in it.
      try {
        await ctx.session.pages.activate(args.page)
      } catch {
        // Still ask: the user may already be looking at it.
      }
      const abort = new AbortController()
      const acting: PendingPick = {
        abort,
        onStop: () => abort.abort(),
        promise: pickElement(ctx.session, args.page, {
          prompt: args.prompt,
          signal: abort.signal,
        }),
      }
      pick = acting
      pendingPicks.set(key, acting)
      acting.promise
        .catch(() => undefined)
        .finally(() => {
          if (pendingPicks.get(key) === acting) pendingPicks.delete(key)
        })
    }
    if (!pick) {
      return errorResult(
        'point: nothing to wait for on this page; call point action=ask.',
      )
    }
    // The picker outlives this call when it hands back "still waiting", so the
    // Stop of the run that waits on it now must still take it off the page.
    const stop = ctx.stopSignal
    if (stop?.aborted) pick.onStop()
    else stop?.addEventListener('abort', pick.onStop, { once: true })

    const waited = await waitWithin(
      pick,
      Math.min(
        ctx.callBudgetMs ?? Number.POSITIVE_INFINITY,
        pointTiming.checkInMs + BUDGET_MARGIN_MS,
      ),
      ctx.signal,
    )
    if (!waited.done) {
      return textResult(
        'Still waiting for the user to point at something; the picker is still up. If they may be away, say so in your reply or carry on another way (point action=cancel removes the picker). Call point action=wait to keep waiting.',
        { page: args.page, status: 'waiting' },
      )
    }
    const outcome = waited.outcome
    if (outcome.status === 'cancelled') {
      return textResult(
        `The user did not point at anything: ${outcome.reason}`,
        {
          page: args.page,
          status: 'cancelled',
        },
      )
    }
    const who = `${outcome.role || outcome.tag || 'element'}${outcome.name ? ` "${outcome.name}"` : ''}`
    response.text(
      [
        `The user pointed at ${who}${outcome.ref ? ` [ref=${outcome.ref}]` : ' (no ref; it is not in the snapshot)'} on ${outcome.url}.`,
        ...(outcome.text && outcome.text !== outcome.name
          ? [`Its text: ${outcome.text}`]
          : []),
        outcome.ref
          ? 'If you are unsure it is what they meant, highlight that ref and ask.'
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    if (outcome.crop) response.image(outcome.crop.data, outcome.crop.mimeType)
    response.data({
      page: args.page,
      status: 'picked',
      ref: outcome.ref,
      role: outcome.role,
      name: outcome.name,
      url: outcome.url,
      bbox: outcome.bbox,
    })
    return undefined
  },
})
