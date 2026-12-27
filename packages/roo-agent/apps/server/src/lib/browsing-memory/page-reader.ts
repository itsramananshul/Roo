/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Reads a tab the user already has open, for browsing memory.
 *
 * Unlike the watch reader it never opens or navigates a tab: it resolves the
 * extension's tab id to a CDP target and runs two short Runtime.evaluate
 * calls on the loaded document. The first is a privacy probe (password
 * fields, payment fields, the main-content root); only when it passes does
 * the second extract markdown with the same DOM walker the `read` tool uses.
 *
 * Tabs the agent tools already attached are read through their session.
 * Other tabs get a short-lived flat session that is detached right after, so
 * a page the user merely visits never gains the Page/DOM/Accessibility
 * domains a tool session enables.
 */

import { buildContentMarkdownExpression } from '@roo/browser-core/content-markdown'
import type { BrowserSession } from '@roo/browser-core/core/session'

export interface PageProbe {
  url: string
  title: string
  hasPassword: boolean
  hasPayment: boolean
  /** CSS selector of the main content root, or null for the whole body. */
  mainSelector: string | null
}

export type TabReadResult =
  | { kind: 'read'; url: string; title: string; markdown: string }
  | { kind: 'sensitive'; reason: 'password-field' | 'payment-form' }
  | { kind: 'navigated-away' }
  | { kind: 'unavailable' }

/** The seam the capturer depends on; tests substitute a fake. */
export interface TabReader {
  read(tabId: number, expectedUrl: string): Promise<TabReadResult>
}

/**
 * In-page probe. Bounded loops only: a hostile page must not be able to make
 * the probe slow. Payment detection looks at autocomplete tokens, field
 * names and the iframes card processors embed.
 */
export const PAGE_PROBE_EXPRESSION = `(function(){
  var doc = document;
  var hasPassword = false;
  var hasPayment = false;
  var cardName = /(card.?(number|num|no)|cc.?(num|number)|cvv|cvc|csc|security.?code|expir)/i;
  var payHost = /(checkout\\.stripe\\.com|braintreegateway\\.com|assets\\.braintreegateway|checkoutshopper|adyen\\.com|paypal\\.com\\/sdk|squareup\\.com|checkout\\.com|recurly\\.com|chargebee\\.com)/i;
  var stripeHost = /js\\.stripe\\.com/i;
  // Stripe.js also embeds invisible measuring/controller frames on every page.
  var stripeHelper = /js\\.stripe\\.com\\/[^?#]*(?:m-outer|controller)/i;
  var fieldsChecked = 0;
  var framesChecked = 0;
  var elementsChecked = 0;
  var roots = [];
  var seen = [];

  function alreadySeen(item) {
    for (var i = 0; i < seen.length; i++) if (seen[i] === item) return true;
    return false;
  }

  function scan(root) {
    if (!root || roots.length >= 60 || alreadySeen(root)) return;
    seen.push(root);
    roots.push(root);
    if (!hasPassword && root.querySelector) {
      if (root.querySelector('input[type="password" i]')) hasPassword = true;
    }
    if (!hasPayment && root.querySelectorAll) {
      var fields = root.querySelectorAll('input, select');
      for (var i = 0; i < fields.length && fieldsChecked < 400 && !hasPayment; i++) {
        fieldsChecked++;
        var f = fields[i];
        var ac = String(f.getAttribute ? f.getAttribute('autocomplete') || '' : f.autocomplete || '').toLowerCase();
        if (ac.indexOf('cc-') >= 0) hasPayment = true;
        else if (cardName.test(String(f.name || '') + ' ' + String(f.id || ''))) hasPayment = true;
      }
    }
    if (!root.querySelectorAll) return;
    var frames = root.querySelectorAll('iframe');
    for (var j = 0; j < frames.length && framesChecked < 60; j++) {
      framesChecked++;
      var frame = frames[j];
      var src = String((frame.getAttribute && frame.getAttribute('src')) || frame.src || '');
      if (!hasPayment && src && (payHost.test(src) || (stripeHost.test(src) && !stripeHelper.test(src)))) hasPayment = true;
      var frameDoc = null;
      try { frameDoc = frame.contentDocument; } catch (e) {}
      if (frameDoc && (frameDoc.body || frameDoc.querySelector)) scan(frameDoc);
    }
    if (hasPassword && hasPayment) return;
    var all = root.querySelectorAll('*');
    for (var k = 0; k < all.length && elementsChecked < 2000 && (!hasPassword || !hasPayment); k++) {
      elementsChecked++;
      var el = all[k];
      var shadow = null;
      try { shadow = el.shadowRoot; } catch (e) {}
      if (shadow) scan(shadow);
    }
  }

  scan(doc);

  var mainSelector = null;
  var candidates = ['main', 'article', '[role="main"]', '#content', '#main'];
  for (var k = 0; k < candidates.length; k++) {
    if (candidates[k] === 'article' && doc.querySelectorAll('article').length !== 1) continue;
    var el = doc.querySelector(candidates[k]);
    if (el && String(el.innerText || '').length > 400) { mainSelector = candidates[k]; break; }
  }
  return {
    url: String(location.href),
    title: String(doc.title || '').slice(0, 500),
    hasPassword: hasPassword,
    hasPayment: hasPayment,
    mainSelector: mainSelector
  };
})()`

type Evaluate = (expression: string) => Promise<unknown>

/** Strips the fragment so the comparison matches how URLs are stored. */
function withoutHash(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return url
  }
}

function asProbe(value: unknown): PageProbe | null {
  if (!value || typeof value !== 'object') return null
  const probe = value as Partial<PageProbe>
  if (typeof probe.url !== 'string') return null
  return {
    url: probe.url,
    title: typeof probe.title === 'string' ? probe.title : '',
    hasPassword: probe.hasPassword === true,
    hasPayment: probe.hasPayment === true,
    mainSelector:
      typeof probe.mainSelector === 'string' ? probe.mainSelector : null,
  }
}

/** A tab blocked by an open dialog never answers, so do not wait a minute. */
const PAGE_EVALUATE_TIMEOUT_MS = 5_000

type TimedResult =
  | { timedOut: true }
  | { timedOut: false; value: unknown }
  | { timedOut: false; error: unknown }

async function evaluateWithTimeout(
  evaluate: Evaluate,
  expression: string,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race<TimedResult>([
      evaluate(expression).then(
        (value) => ({ timedOut: false as const, value }),
        (error) => ({ timedOut: false as const, error }),
      ),
      new Promise<TimedResult>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
      }),
    ])
    if (result.timedOut) return result
    if ('error' in result) throw result.error
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * The two-step read over any evaluate function. Exported so the decision
 * logic (navigated away, sensitive, main root) is testable with a fake page.
 */
export async function readWithEvaluate(
  evaluate: Evaluate,
  expectedUrl: string,
  timeoutMs = PAGE_EVALUATE_TIMEOUT_MS,
): Promise<TabReadResult> {
  const probeResult = await evaluateWithTimeout(
    evaluate,
    PAGE_PROBE_EXPRESSION,
    timeoutMs,
  )
  if (probeResult.timedOut) return { kind: 'unavailable' }
  const probe = asProbe(probeResult.value)
  if (!probe) return { kind: 'unavailable' }
  if (withoutHash(probe.url) !== withoutHash(expectedUrl)) {
    return { kind: 'navigated-away' }
  }
  if (probe.hasPassword) return { kind: 'sensitive', reason: 'password-field' }
  if (probe.hasPayment) return { kind: 'sensitive', reason: 'payment-form' }
  const markdownResult = await evaluateWithTimeout(
    evaluate,
    buildContentMarkdownExpression({
      selector: probe.mainSelector ?? undefined,
      includeLinks: false,
      includeImages: false,
    }),
    timeoutMs,
  )
  if (markdownResult.timedOut) return { kind: 'unavailable' }
  return {
    kind: 'read',
    url: probe.url,
    title: probe.title,
    markdown:
      typeof markdownResult.value === 'string' ? markdownResult.value : '',
  }
}

interface EvaluateResult {
  result?: { value?: unknown }
  exceptionDetails?: unknown
}

function resultValue(result: unknown): unknown {
  const evaluated = result as EvaluateResult | undefined
  if (!evaluated || evaluated.exceptionDetails) return undefined
  return evaluated.result?.value
}

export class CdpTabReader implements TabReader {
  constructor(private readonly browser: BrowserSession) {}

  async read(tabId: number, expectedUrl: string): Promise<TabReadResult> {
    if (!this.browser.isConnected()) return { kind: 'unavailable' }
    const pageId = (await this.browser.pages.resolveTabIds([tabId])).get(tabId)
    if (pageId === undefined) return { kind: 'unavailable' }
    const info = this.browser.pages.getInfo(pageId)
    if (!info) return { kind: 'unavailable' }

    const attached = this.browser.pages.getAttachedSession(pageId)
    if (attached) {
      return await readWithEvaluate(
        async (expression) =>
          resultValue(
            await attached.Runtime.evaluate({
              expression,
              returnByValue: true,
            }),
          ),
        expectedUrl,
      )
    }

    const attachedTemp = (await this.browser.cdp('Target.attachToTarget', {
      targetId: info.targetId,
      flatten: true,
    })) as { sessionId?: string }
    const sessionId = attachedTemp?.sessionId
    if (!sessionId) return { kind: 'unavailable' }
    try {
      return await readWithEvaluate(
        async (expression) =>
          resultValue(
            await this.browser.cdp(
              'Runtime.evaluate',
              { expression, returnByValue: true },
              sessionId,
            ),
          ),
        expectedUrl,
      )
    } finally {
      await this.browser
        .cdp('Target.detachFromTarget', { sessionId })
        .catch(() => undefined)
    }
  }
}
