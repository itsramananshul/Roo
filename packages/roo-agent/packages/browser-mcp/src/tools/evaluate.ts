import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import { z } from 'zod/v4'
import {
  defineTool,
  errorResult,
  textResult,
  throwIfAborted,
} from './framework'
import { writeTempToolOutputFile } from './output-file'
import { formatDialogNote, pageUiOf, raceDialog } from './page-ui-notes'
import { wrapUntrusted } from './trust-boundary'

// No fixed limit on how long a script may run (owner policy: agent work is
// never cut off by a clock). Awaited work (fetch, timers) is not cut off by
// the CDP request timeout either (see backends/cdp.ts). The user's Stop is
// what ends a script: it aborts the call's signal, and the handler then calls
// Runtime.terminateExecution so a runaway synchronous loop stops freezing the
// tab, and tells a script that is waiting not to go on (wrapScript). The agent
// may still pass its own `timeout` for a script it expects to misbehave; that
// is the agent's choice, not a ceiling.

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
    // Stop may have come while the page was being attached.
    throwIfAborted(ctx.signal)
    const pageUi = pageUiOf(ctx.session)
    const pendingDialog = pageUi?.pendingDialog(args.page)
    if (pendingDialog) {
      return textResult(
        `evaluate: the script was not run: a dialog is already open on page ${args.page}, and the page stays paused until it is answered. ${formatDialogNote(pendingDialog)} Answer it with the dialog tool, then call evaluate again if the script is still needed.`,
        { page: args.page, dialogOpen: true, scriptRan: false },
      )
    }
    const timeout = agentTimeout(args.timeout)
    const inlineLimit = resolveInlineLimit(args.maxChars)
    const script = wrapScript(args.code)
    const startedAt = performance.now()
    // Stop must reach a script that is still running: the call's abort alone
    // only stops waiting for it, while a synchronous loop would keep the
    // user's tab frozen. terminateExecution ends the current (or next) script
    // in this page's isolate; it is best effort, since the page may be gone.
    let stopped = false
    let watchdog: { stop: () => void } | undefined
    const onStop = () => {
      stopped = true
      watchdog?.stop()
      // Answers only once some script has ended, so it is not waited for.
      void Promise.try(() => session.Runtime.terminateExecution()).catch(
        () => undefined,
      )
      // It ends only JavaScript that is running right now.
      void stopWaitingScript(session.Runtime, script.stop)
    }
    ctx.signal?.addEventListener('abort', onStop, { once: true })
    let result: Awaited<ReturnType<typeof session.Runtime.evaluate>>
    if (timeout !== undefined)
      watchdog = watchSyncBlock(session.Runtime, timeout)
    try {
      // A script that opens an alert/confirm (often a click on Submit or
      // Delete) freezes until the dialog is answered. Return as soon as one
      // opens so the agent can answer it, instead of waiting on a page that
      // cannot move until it does.
      const race = await raceDialog(pageUi, args.page, () =>
        session.Runtime.evaluate({
          expression: script.expression,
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
      watchdog?.stop()
      ctx.signal?.removeEventListener('abort', onStop)
    }

    const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    if (result.exceptionDetails) {
      if (stopped) {
        return errorResult(
          `evaluate: script stopped after ${formatSeconds(performance.now() - startedAt)}: it was still running`,
        )
      }
      // The page can choose the error's text, so it is as untrusted as a result.
      const detail = exceptionDetail(result.exceptionDetails)
      return await scriptFailed(detail, origin, inlineLimit)
    }

    // null is a value of its own ("nothing found"), not a missing one.
    const value =
      result.result?.value === undefined
        ? result.result?.description
        : result.result.value
    const text = value === undefined ? 'undefined' : safeStringify(value)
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
/**
 * Chromium's own `timeout` only covers the first stretch before an await.
 * This watches the page with cheap probes and ends a main thread that has
 * stayed blocked for the whole timeout anywhere in the script; work that is
 * only waiting (timers, requests) leaves the thread free and is not cut off.
 */
function watchSyncBlock(
  runtime: {
    evaluate: (params: {
      expression: string
      returnByValue: boolean
    }) => Promise<unknown>
    terminateExecution?: () => Promise<unknown>
  },
  timeoutMs: number,
): { stop: () => void } {
  let done = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let probing = false
  let lastTerminate = 0
  const startedAt = Date.now()
  const every = Math.max(10, Math.min(100, Math.floor(timeoutMs / 4)))
  const tick = () => {
    if (done) return
    const now = Date.now()
    if (probing && now - startedAt >= timeoutMs) {
      if (now - lastTerminate >= Math.max(every, 50)) {
        lastTerminate = now
        void Promise.try(() => runtime.terminateExecution?.()).catch(
          () => undefined,
        )
      }
      timer = setTimeout(tick, every)
      return
    }
    if (!probing) {
      probing = true
      Promise.try(() =>
        runtime.evaluate({ expression: '0', returnByValue: true }),
      ).then(
        () => {
          probing = false
        },
        () => {
          probing = false
        },
      )
    }
    timer = setTimeout(tick, every)
  }
  timer = setTimeout(tick, every)
  return {
    stop() {
      done = true
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/** A failed script's reason, kept inline and spilled to a file when it is huge. */
async function scriptFailed(
  detail: string,
  origin: string,
  inlineLimit: number,
) {
  if (detail.length <= inlineLimit) {
    return errorResult(
      `evaluate: the script failed.\n${wrapUntrusted(detail, origin)}`,
    )
  }
  const excerpt = detail.slice(0, inlineLimit)
  try {
    const path = await writeTempToolOutputFile({
      toolName: 'evaluate',
      extension: 'txt',
      content: wrapUntrusted(detail, origin),
    })
    return errorResult(
      [
        'evaluate: the script failed.',
        wrapUntrusted(excerpt, origin),
        `Error text truncated at ${inlineLimit} chars. Full error (${detail.length} chars) saved to: ${path}`,
      ].join('\n\n'),
    )
  } catch (error) {
    const saveError = error instanceof Error ? error.message : String(error)
    return errorResult(
      [
        'evaluate: the script failed.',
        wrapUntrusted(excerpt, origin),
        `Error text truncated at ${inlineLimit} chars. Full error (${detail.length} chars) could not be saved to a Roo output file: ${saveError}`,
      ].join('\n\n'),
    )
  }
}

/** The thrown value's own text: a string, an object's fields, or an Error's description. */
function exceptionDetail(details: {
  text: string
  exception?: {
    description?: string
    value?: unknown
    unserializableValue?: string
    preview?: {
      properties?: Array<{ name: string; type: string; value?: string }>
    }
  }
}): string {
  const exception = details.exception
  if (exception) {
    if (typeof exception.value === 'string') return exception.value
    if (exception.unserializableValue !== undefined) {
      return exception.unserializableValue
    }
    if (exception.value !== undefined) {
      try {
        const encoded = JSON.stringify(exception.value, null, 2)
        if (encoded !== undefined) return encoded
      } catch {
        // Fall through to the description.
      }
    }
    if (
      exception.description &&
      exception.description !== 'Object' &&
      exception.description !== 'Array'
    ) {
      return exception.description
    }
    const properties = exception.preview?.properties
    if (properties && properties.length > 0) {
      return `{ ${properties
        .map((property) =>
          property.value !== undefined
            ? `${property.name}: ${JSON.stringify(property.value)}`
            : `${property.name}: ${property.type}`,
        )
        .join(', ')} }`
    }
    if (exception.description) return exception.description
  }
  return details.text
}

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

/**
 * Wraps the agent's code so that Stop also ends it while it waits. The code
 * gets its own setTimeout, setInterval, requestAnimationFrame,
 * requestIdleCallback and fetch: the page's, except that after `stop` ran in
 * the page nothing that waited on them goes on. The wrapped call then rejects.
 * The page's own globals stay as they are. The code starts on line 2, as line
 * numbers in its errors count from there.
 */
function wrapScript(code: string): { expression: string; stop: string } {
  const key = `Symbol.for('roo.evaluate.${crypto.randomUUID()}')`
  return {
    expression: `(${RUN_STOPPABLE})(${key}, (setTimeout, setInterval, requestAnimationFrame, requestIdleCallback, fetch) => (async () => {\n${code}\n})())`,
    stop: `(globalThis[${key}]?.(), true)`,
  }
}

// `Promise` is taken from an async function, as a page may replace its own.
const RUN_STOPPABLE = `async (key, script) => {
  const Promise = (async () => {})().constructor;
  let stopped = false, stop;
  const halted = new Promise((_, reject) => { stop = () => { stopped = true; reject(new Error('Stopped')) } });
  const never = new Promise(() => {});
  const waits = (promise) => promise.then((value) => stopped ? never : value, (error) => { if (stopped) return never; throw error });
  const callsBack = (native) => native && ((callback, ...rest) => native.call(globalThis, typeof callback === 'function' ? (...args) => { if (!stopped) callback(...args) } : callback, ...rest));
  const fetches = (native) => native && ((...args) => stopped ? never : waits(native.apply(globalThis, args).then((response) => {
    for (const name of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']) {
      const read = response[name];
      if (read) Object.defineProperty(response, name, { value: () => waits(read.call(response)), configurable: true, writable: true });
    }
    return response;
  })));
  const plain = (value, path) => {
    if (value === null) return null;
    const type = typeof value;
    if (type === 'bigint') return value.toString();
    if (type === 'number') return Number.isFinite(value) ? value : String(value);
    if (type !== 'object') return type === 'function' || type === 'symbol' ? String(value) : value;
    if (path.includes(value)) return '[Circular]';
    if (typeof Node === 'function' && value instanceof Node) return typeof value.outerHTML === 'string' ? value.outerHTML : value.nodeName;
    if (typeof value.toJSON === 'function') { try { const json = value.toJSON(); if (json !== value) return plain(json, [...path, value]); } catch {} }
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Map) {
      const entries = [...value.entries()];
      if (entries.every(([k]) => typeof k === 'string')) { const out = {}; for (const [k, v] of entries) Object.defineProperty(out, k, { value: plain(v, [...path, value]), enumerable: true, writable: true, configurable: true }); return out; }
      return entries.map(([k, v]) => [plain(k, [...path, value]), plain(v, [...path, value])]);
    }
    if (value instanceof Set) return [...value].map((item) => plain(item, [...path, value]));
    if (Array.isArray(value)) return value.map((item) => plain(item, [...path, value]));
    const out = {};
    for (const key of Object.keys(value)) Object.defineProperty(out, key, { value: plain(value[key], [...path, value]), enumerable: true, writable: true, configurable: true });
    return out;
  };
  try { Object.defineProperty(globalThis, key, { value: stop, configurable: true }) } catch {}
  try {
    return plain(await Promise.race([halted, script(callsBack(globalThis.setTimeout), callsBack(globalThis.setInterval), callsBack(globalThis.requestAnimationFrame), callsBack(globalThis.requestIdleCallback), fetches(globalThis.fetch))]), []);
  } finally { delete globalThis[key] }
}`.replaceAll(/\n\s*/g, ' ')

/**
 * Tells a waiting script to stay stopped. The termination sent before may hit
 * this call instead of the script, so it is sent again then.
 */
async function stopWaitingScript(
  runtime: {
    evaluate: (params: {
      expression: string
      returnByValue: boolean
    }) => Promise<{ exceptionDetails?: unknown }>
  },
  stop: string,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const reply = await runtime.evaluate({
        expression: stop,
        returnByValue: true,
      })
      if (!reply?.exceptionDetails) return
    } catch {
      // Terminated, or the page is gone; the next attempt tells.
    }
  }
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
