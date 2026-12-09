import { TOOL_LIMITS } from '@browseros/shared/constants/limits'
import { z } from 'zod/v4'
import { clampTimeout, defineTool, errorResult, textResult } from './framework'
import { writeTempToolOutputFile } from './output-file'
import { wrapUntrusted } from './trust-boundary'

// Runtime.evaluate's `timeout` terminates only synchronous execution (a
// runaway loop freezing the user's tab); awaited work (fetch, timers) is not
// cut off by it, nor by the CDP request timeout (see backends/cdp.ts), and
// runs until it settles or the user presses Stop. A safety bound, not a
// limit on how long the agent's page work may take.
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 30_000

// Ceiling for the opt-in `maxChars`: a caller may pull up to this much of a large
// result inline instead of having it spilled to a local file. The default inline
// size stays small (INLINE_PAGE_CONTENT_MAX_CHARS) so ordinary results do not
// flood the model's context.
const MAX_INLINE_OVERRIDE_CHARS = 200_000

const DESCRIPTION = `Evaluate JavaScript in a page context through CDP Runtime.evaluate. Use this for page-state reads or small DOM scripts that are awkward with read/grep. Return a value to read it back. \`timeout\` (max 30000 ms) stops only synchronous code that blocks the page that long; awaited work (fetches, timers, promises) is not cut off and is awaited until it settles or the user stops the task. A result larger than the inline limit is truncated and its full text is written to a local file whose path a remote MCP client cannot read; return only what you need, or raise \`maxChars\` to receive more of the value inline.`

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
          'Max time synchronous code may block the page, in ms (default and cap 30000). Awaited work is not limited by it.',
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
    const timeout = clampTimeout(
      args.timeout,
      DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    )
    const startedAt = performance.now()
    let result: Awaited<ReturnType<typeof session.Runtime.evaluate>>
    try {
      result = await session.Runtime.evaluate({
        expression: wrapAsAsyncIife(args.code),
        returnByValue: true,
        awaitPromise: true,
        timeout,
        userGesture: true,
      })
    } catch (error) {
      if (isTimeoutTermination(error, performance.now() - startedAt, timeout)) {
        return errorResult(
          `evaluate: script stopped after ${formatSeconds(timeout)}: it was still running`,
        )
      }
      throw error
    }

    if (result.exceptionDetails) {
      return errorResult(
        `evaluate: ${
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text
        }`,
      )
    }

    const value = result.result?.value ?? result.result?.description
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
            `Evaluate result truncated at ${inlineLimit} chars. Full result (${text.length} chars) could not be saved to a BrowserOS output file: ${saveError}`,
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
  const message = error instanceof Error ? error.message : String(error)
  const terminated =
    /\bInternal error\b/.test(message) ||
    /Execution was terminated/.test(message)
  // Small allowance for clock skew between this process and the renderer.
  return terminated && elapsedMs >= timeoutMs * 0.9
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
