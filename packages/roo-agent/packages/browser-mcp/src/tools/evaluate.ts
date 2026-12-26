import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { writeTempToolOutputFile } from './output-file'
import { formatDialogNote, pageUiOf, raceDialog } from './page-ui-notes'
import { wrapUntrusted } from './trust-boundary'

// No fixed limit on how long a script may run (owner policy: agent work is
// never cut off by a clock). Awaited work (fetch, timers) is not cut off by
// the CDP request timeout either (see backends/cdp.ts). The user's Stop is
// what ends a script: it aborts the call's signal, and the handler then calls
// Runtime.terminateExecution so a runaway synchronous loop stops freezing the
// tab. The agent may still pass its own `timeout` for a script it expects to
// misbehave; that is the agent's choice, not a ceiling.

// Ceiling for the opt-in `maxChars`: a caller may pull up to this much of a large
// result inline instead of having it spilled to a local file. The default inline
// size stays small (INLINE_PAGE_CONTENT_MAX_CHARS) so ordinary results do not
// flood the model's context.
const MAX_INLINE_OVERRIDE_CHARS = 200_000

const DESCRIPTION = `Evaluate JavaScript in a page context through CDP Runtime.evaluate. Use this for page-state reads or small DOM scripts that are awkward with read/grep. Return a value to read it back. There is no time limit: the script runs until it settles or the user stops the task, which terminates it. Pass \`timeout\` only to stop synchronous code you expect may block the page longer than that; awaited work (fetches, timers, promises) is never cut off by it. A result larger than the inline limit is truncated and its full text is written to a local file whose path a remote MCP client cannot read; return only what you need, or raise \`maxChars\` to receive more of the value inline.`

export const evaluate = defineTool({
  name: 'evaluate',
  description: DESCRIPTION,
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      code: z
        .string()
        .describe(
          'Async-capable JS body evaluated inside the page. Use `return` to read a value.',
        ),
      timeout: z
        .number()
        .optional()
        .describe(
          'Optional: stop synchronous code that blocks the page longer than this, in ms. Default: no limit (Stop ends the script). Awaited work is not limited by it.',
        ),
      maxChars: z
        .number()
        .optional()
        .describe(
          'Max size of the result kept inline, in characters (default 5000, max 200000). A larger result is truncated inline and its full text is written to a local file, whose path a remote MCP client cannot open; raise this to receive more of the value inline.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Run JavaScript in page',
    destructiveHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    const { session } = await ctx.session.pages.getSession(args.page)
    const timeout = agentTimeout(args.timeout)
    const startedAt = performance.now()
    // Stop must reach a script that is still running: the call's abort alone
    // only stops waiting for it, while a synchronous loop would keep the
    // user's tab frozen. terminateExecution ends the current (or next) script
    // in this page's isolate; it is best effort, since the page may be gone.
    let stopped = false
    const onStop = () => {
      stopped = true
      void Promise.resolve()
        .then(() => session.Runtime.terminateExecution())
        .catch(() => undefined)
    }
    ctx.signal?.addEventListener('abort', onStop, { once: true })
    let result: Awaited<ReturnType<typeof session.Runtime.evaluate>>
    try {
      // A script that opens an alert/confirm (often a click on Submit or
      // Delete) freezes until the dialog is answered. Return as soon as one
      // opens so the agent can answer it, instead of waiting on a page that
      // cannot move until it does.
      const race = await raceDialog(pageUiOf(ctx.session), args.page, () =>
        session.Runtime.evaluate({
          expression: wrapAsAsyncIife(args.code),
          returnByValue: true,
          awaitPromise: true,
          ...(timeout !== undefined && { timeout }),
          userGesture: true,
        }),
      )
      if (race.kind === 'dialog') {
        return textResult(
          `evaluate: the page opened a dialog while the script ran, and the page is paused until it is answered. ${formatDialogNote(race.dialog)} Answer it with the dialog tool; the script's result is not returned, so check the page afterwards.`,
          { page: args.page, dialogOpen: true },
        )
      }
      result = race.value
    } catch (error) {
      const elapsed = performance.now() - startedAt
      if (
        (stopped && isTermination(error)) ||
        (timeout !== undefined && isTimeoutTermination(error, elapsed, timeout))
      ) {
        return errorResult(
          `evaluate: script stopped after ${formatSeconds(stopped ? elapsed : (timeout as number))}: it was still running`,
        )
      }
      throw error
    } finally {
      ctx.signal?.removeEventListener('abort', onStop)
    }

    if (result.exceptionDetails) {
      return errorResult(
        `evaluate: ${
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text
        }`,
      )
    }

    // null is a value of its own ("nothing found"), not a missing one.
    const value =
      result.result?.value === undefined
        ? result.result?.description
        : result.result.value
    const text = value === undefined ? 'undefined' : safeStringify(value)
    const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    const inlineLimit = resolveInlineLimit(args.maxChars)
    if (text.length > inlineLimit) {
      const excerpt = text.slice(0, inlineLimit)
      const wrappedText = wrapUntrusted(text, origin)
      const contentLength = wrappedText.length
      try {
        const path = await writeTempToolOutputFile({
          toolName: 'evaluate',
          extension: 'txt',
          content: wrappedText,
        })
        return textResult(
          [
            wrapUntrusted(excerpt, origin),
            `Evaluate result truncated at ${inlineLimit} chars. Full result (${text.length} chars) saved to: ${path}`,
          ].join('\n\n'),
          {
            page: args.page,
            contentLength,
            writtenToFile: true,
            path,
          },
        )
      } catch (error) {
        const saveError = error instanceof Error ? error.message : String(error)
        return textResult(
          [
            wrapUntrusted(excerpt, origin),
            `Evaluate result truncated at ${inlineLimit} chars. Full result (${text.length} chars) could not be saved to a Roo output file: ${saveError}`,
          ].join('\n\n'),
          {
            page: args.page,
            contentLength,
            writtenToFile: false,
            outputWriteFailed: true,
            error: saveError,
          },
        )
      }
    }

    return textResult(wrapUntrusted(text, origin), {
      page: args.page,
      value,
    })
  },
})

/**
 * Whether a failed Runtime.evaluate is Chromium terminating a script that was
 * still running at the `timeout` bound. Chromium reports that as a bare
 * protocol "Internal error" (or "Execution was terminated"), which says nothing
 * about why, so it is only read as the timeout once that much time has passed;
 * an early internal error is a different failure and is passed through.
 */
function isTimeoutTermination(
  error: unknown,
  elapsedMs: number,
  timeoutMs: number,
): boolean {
  // Small allowance for clock skew between this process and the renderer.
  return isTermination(error) && elapsedMs >= timeoutMs * 0.9
}

/** Chromium's report of a script it terminated (timeout or terminateExecution). */
function isTermination(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    /\bInternal error\b/.test(message) ||
    /Execution was terminated/.test(message)
  )
}

/** The agent's own optional `timeout`, or undefined for no limit. */
function agentTimeout(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined
  }
  return Math.round(value)
}

/** 30000 -> "30 s", 1500 -> "1.5 s". */
function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`
}

function wrapAsAsyncIife(code: string): string {
  return `(async () => {\n${code}\n})()`
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Resolves the inline size budget: the caller's `maxChars` capped at
 * `MAX_INLINE_OVERRIDE_CHARS`, or the small default when unset. A result larger
 * than this is truncated inline and its full text spilled to a file. Measured in
 * the same units as `String.length` (UTF-16 code units) to match the inline limit.
 */
export function resolveInlineLimit(maxChars: number | undefined): number {
  if (maxChars === undefined) return TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS
  return Math.min(Math.max(0, Math.floor(maxChars)), MAX_INLINE_OVERRIDE_CHARS)
}
