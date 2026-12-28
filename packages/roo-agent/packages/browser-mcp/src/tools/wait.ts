import { z } from 'zod/v4'
import { busyTabAdvice, busyTabTiming, endTabWait } from './busy-tab'
import { boundedByBudget, startCallBudget } from './call-budget'
import {
  abortableDelay,
  defineTool,
  errorResult,
  type ToolContext,
  type ToolResult,
  textResult,
  throwIfAborted,
} from './framework'
import { formatDialogNote, pageUiOf, raceDialog } from './page-ui-notes'
import { pageHeldByOther } from './tab-guard'

// Default pause for for="time"; kept separate from the timeout so a large
// timeout can't balloon a no-value pause (a model that crams the duration
// into timeout still only pauses this long by default).
export const DEFAULT_PAUSE_MS = 2_000
// Waiting is this tool's explicit purpose, so nothing here imposes a time
// limit (the owner forbids cutting off agent work): a pause lasts as long as
// asked (#2701: never silently shortened). A text/selector wait never gives
// up either, but it checks in with the agent every CHECK_IN_MS so a wait for
// something that will not appear can't hold the task silently. Only a
// caller-supplied `timeout` ends a wait for good (matched: false).
//
// A client that abandons calls after a fixed ceiling (ToolContext.callBudgetMs,
// see call-budget.ts) gets a "still waiting" hand-back just before it, with
// the arguments that continue the same wait; the wait itself never gives up.
const POLL_MS = 300
// A text/selector wait reports back to the agent at least this often, even
// for clients with no call ceiling. This is a check-in, not a give-up: the
// result carries the arguments that continue the same wait. Without it a
// wait for text that lives where document.body can't see it (a PDF viewer,
// a cross-origin frame, a page that navigated elsewhere) held the agent
// silently until the user steered it.
export const CHECK_IN_MS = 30_000
/** Overridable in tests only. */
export const waitTiming = { checkInMs: CHECK_IN_MS }

export const wait = defineTool({
  name: 'wait',
  description:
    'Pause before continuing. Prefer acting directly and reading the diff; use wait only when there is no reliable UI signal yet. for="time" (default) pauses for value ms, never shortened (an explicit timeout caps it lower); "text" waits for a substring to appear; "selector" waits for a CSS selector to match. "text"/"selector" poll the page, including open shadow roots, and same-origin frames (not PDF viewers or cross-origin frames); they return { matched: true }, or { matched: false } when your timeout ran out - they do not throw, so check matched before trusting the page is ready. They check back every 30s with stillWaiting: true; then look at the page before deciding, and call wait again with the arguments given only if the thing is still coming. "free" waits until no other agent works in the page any more. value is optional; for "time" it defaults to 2000ms, so calling wait with just a page pauses ~2s.',
  input: z
    .object({
      page: z.number().int(),
      for: z
        .enum(['text', 'selector', 'time', 'free'])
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

    if (args.for === 'free') {
      return await waitUntilFree(ctx, args.page, args.timeout)
    }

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
    const expression = waitExpression(args.for, value)

    const startedAt = Date.now()
    const deadline =
      timeout === undefined ? Number.POSITIVE_INFINITY : startedAt + timeout
    const checkIn = startCallBudget({
      callBudgetMs: Math.min(
        ctx.callBudgetMs ?? waitTiming.checkInMs,
        waitTiming.checkInMs,
      ),
    })
    while (Date.now() < deadline) {
      throwIfAborted(ctx.signal)
      const race = await raceDialog(pageUiOf(ctx.session), args.page, () =>
        session.Runtime.evaluate({ expression, returnByValue: true }),
      )
      if (race.kind === 'dialog') {
        return textResult(
          `stopped waiting for ${args.for} ${JSON.stringify(value)}: the page opened a dialog and is paused until it is answered. ${formatDialogNote(race.dialog)} Answer it with the dialog tool, then wait again if needed.`,
          { matched: false, dialogOpen: true },
        )
      }
      const result = race.value
      if (result.result?.value === INVALID_SELECTOR) {
        return errorResult(
          `wait: ${JSON.stringify(value)} is not a valid CSS selector, so it can never match. To wait for words on the page, use for="text".`,
        )
      }
      if (result.result?.value === true) {
        return textResult(`matched (${args.for})`, { matched: true })
      }
      // A timeout the caller set that has run out wins over a check-in.
      if (Date.now() >= deadline) break
      if (budget.expired() || checkIn.expired()) {
        const next = {
          page: args.page,
          for: args.for,
          value,
          ...(timeout !== undefined && {
            timeout: Math.max(1, deadline - Date.now()),
          }),
        }
        return textResult(
          `still waiting for ${args.for} ${JSON.stringify(value)}: not matched yet after ${Date.now() - startedAt}ms. It may never appear here: check the page (snapshot or screenshot), since the text can sit in a PDF viewer or cross-origin frame this wait can't read, or the page may have gone elsewhere. To keep waiting, call wait again with ${JSON.stringify(next)}.`,
          { matched: false, stillWaiting: true, next },
        )
      }
      await abortableDelay(
        boundedByBudget(
          boundedByBudget(
            Math.min(POLL_MS, Math.max(0, deadline - Date.now())),
            budget,
          ),
          checkIn,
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

/** Waits until no other agent works in the page, without looking into it. */
async function waitUntilFree(
  ctx: ToolContext,
  page: number,
  timeout: number | undefined,
): Promise<ToolResult> {
  const { session, caller, signal } = ctx
  const checkInMs = Math.min(
    ctx.callBudgetMs ?? busyTabTiming.checkInMs,
    busyTabTiming.checkInMs,
  )
  const until = Date.now() + Math.min(checkInMs, timeout ?? checkInMs)
  for (;;) {
    throwIfAborted(signal)
    if (!(await session.pages.refresh(page))) {
      return errorResult(
        `wait: page ${page} is not open any more. Open the site in a tab of your own (tabs action="new").`,
      )
    }
    if (!caller || !pageHeldByOther(session, caller, page)) {
      if (caller) endTabWait(session, caller.id, page)
      return textResult(
        `Page ${page} is free now. Take a snapshot first, as the other agent may have changed it.`,
        { matched: true },
      )
    }
    const advice = busyTabAdvice(session, caller.id, page)
    if (advice.isOver) {
      return textResult(
        `Page ${page} is still in use by another agent. ${advice.text}`,
        { matched: false },
      )
    }
    if (Date.now() >= until) {
      const next = { page, for: 'free' }
      return textResult(
        `Page ${page} is still in use by another agent. Do what else there is to do, then call wait again with ${JSON.stringify(next)}.`,
        { matched: false, stillWaiting: true, next },
      )
    }
    await abortableDelay(
      Math.min(busyTabTiming.pollMs, Math.max(0, until - Date.now())),
      signal,
    )
  }
}

/** What the page check answers for a selector the browser cannot parse. */
const INVALID_SELECTOR = 'invalid-selector'

/**
 * The page check for a text/selector wait. It also looks inside same-origin
 * frames and open shadow roots, where many course, form and web-component
 * pages render their content.
 */
export function waitExpression(kind: 'text' | 'selector', value: string) {
  const needle = JSON.stringify(value)
  const text = value.replace(/\s+/g, ' ').trim()
  const check =
    kind === 'text'
      ? `(d) => shows(d.body?.innerText ?? '') || shows(shadowText(d))`
      : `(d) => !!d.querySelector(${needle}) || inShadow(d, (root) => !!root.querySelector(${needle}))`
  const valid =
    kind === 'text'
      ? ''
      : `try { document.createDocumentFragment().querySelector(${needle}); } catch { return '${INVALID_SELECTOR}'; }`
  return `(() => {
  ${valid}
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const anyCase = new RegExp(${JSON.stringify(wholeWords(text))}, 'u');
  const shows = (s) => {
    const shown = norm(s);
    return shown.includes(${JSON.stringify(text)}) || anyCase.test(shown.toLowerCase());
  };
  const skipped = new Set(['script', 'style', 'noscript', 'template']);
  const block = new Set(['address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']);
  const visible = (el) => {
    try {
      if (typeof el.checkVisibility === 'function') {
        return el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
      }
      if (typeof getComputedStyle === 'function') {
        const s = getComputedStyle(el);
        if (s && (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse')) return false;
      }
    } catch {}
    return true;
  };
  const eachElement = (base, fn) => {
    if (typeof base.createTreeWalker === 'function') {
      const walker = base.createTreeWalker(base, 1);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (fn(node)) return true;
      }
      return false;
    }
    for (const node of base.querySelectorAll ? base.querySelectorAll('*') : []) {
      if (fn(node)) return true;
    }
    return false;
  };
  const shadowText = (root) => {
    let text = '';
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) { text += (node.nodeValue || '').replace(/\\s+/g, ' '); return; }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      const tag = node.tagName ? String(node.tagName).toLowerCase() : '';
      if (skipped.has(tag)) return;
      if (node.nodeType === 1 && !visible(node)) return;
      if (tag === 'br') { text += '\\n'; return; }
      const isBlock = block.has(tag);
      if (isBlock) text += '\\n';
      for (const child of node.childNodes || []) walk(child);
      if (isBlock) text += '\\n';
    };
    const find = (base) => {
      eachElement(base, (el) => {
        if (!el.shadowRoot || !visible(el)) return false;
        walk(el.shadowRoot);
        find(el.shadowRoot);
        return false;
      });
    };
    find(root);
    return text;
  };
  const inShadow = (root, test) => {
    return eachElement(root, (el) => {
      if (!el.shadowRoot) return false;
      try { if (test(el.shadowRoot)) return true; } catch {}
      return inShadow(el.shadowRoot, test);
    });
  };
  const check = ${check};
  const seen = new Set();
  const visit = (d, depth) => {
    if (!d || seen.has(d) || depth > 4) return false;
    seen.add(d);
    try { if (check(d)) return true; } catch { return false; }
    for (const f of d.querySelectorAll('iframe,frame')) {
      let inner = null;
      try { inner = f.contentDocument; } catch {}
      if (visit(inner, depth + 1)) return true;
    }
    return false;
  };
  return visit(document, 0);
})()`
}

/** Letters of scripts with capitals, their accents, and digits. */
const WORD = '[\\p{Cased}\\p{M}\\p{N}_]'

/**
 * A pattern for the lower-cased page text that finds `text` in any case, but
 * not inside a longer word: "Paid" is shown by "PAID", not by "Unpaid". A side
 * that starts or ends with a symbol, or with a letter of a script without
 * capitals (these often have no spaces either), needs no word boundary.
 */
function wholeWords(text: string): string {
  const lower = text.toLowerCase()
  const escaped = lower.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
  const before = new RegExp(`^${WORD}`, 'u').test(lower) ? `(?<!${WORD})` : ''
  const after = new RegExp(`${WORD}$`, 'u').test(lower) ? `(?!${WORD})` : ''
  return `${before}${escaped}${after}`
}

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
