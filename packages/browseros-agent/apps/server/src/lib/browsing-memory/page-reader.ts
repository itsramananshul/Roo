/**
 * @license
 * Copyright 2025 BrowserOS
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

import { buildContentMarkdownExpression } from '@browseros/browser-core/content-markdown'
import type { BrowserSession } from '@browseros/browser-core/core/session'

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
  var hasPassword = !!doc.querySelector('input[type="password" i]');
  var hasPayment = false;
  var fields = doc.querySelectorAll('input, select');
  var cardName = /(card.?(number|num|no)|cc.?(num|number)|cvv|cvc|csc|security.?code|expir)/i;
  for (var i = 0; i < fields.length && i < 400 && !hasPayment; i++) {
    var f = fields[i];
    var ac = String(f.getAttribute('autocomplete') || '').toLowerCase();
    if (ac.indexOf('cc-') >= 0) hasPayment = true;
    else if (cardName.test(String(f.name || '') + ' ' + String(f.id || ''))) hasPayment = true;
  }
  if (!hasPayment) {
    var frames = doc.querySelectorAll('iframe[src]');
    var payHost = /(js\\.stripe\\.com|checkout\\.stripe\\.com|braintreegateway\\.com|assets\\.braintreegateway|checkoutshopper|adyen\\.com|paypal\\.com\\/sdk|squareup\\.com|checkout\\.com|recurly\\.com|chargebee\\.com)/i;
    for (var j = 0; j < frames.length && j < 60 && !hasPayment; j++) {
      if (payHost.test(String(frames[j].src || ''))) hasPayment = true;
    }
  }
  var mainSelector = null;
  var candidates = ['main', 'article', '[role="main"]', '#content', '#main'];
  for (var k = 0; k < candidates.length; k++) {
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

/**
 * The two-step read over any evaluate function. Exported so the decision
 * logic (navigated away, sensitive, main root) is testable with a fake page.
 */
export async function readWithEvaluate(
  evaluate: Evaluate,
  expectedUrl: string,
): Promise<TabReadResult> {
  const probe = asProbe(await evaluate(PAGE_PROBE_EXPRESSION))
  if (!probe) return { kind: 'unavailable' }
  if (withoutHash(probe.url) !== withoutHash(expectedUrl)) {
    return { kind: 'navigated-away' }
  }
  if (probe.hasPassword) return { kind: 'sensitive', reason: 'password-field' }
  if (probe.hasPayment) return { kind: 'sensitive', reason: 'payment-form' }
  const markdown = await evaluate(
    buildContentMarkdownExpression({
      selector: probe.mainSelector ?? undefined,
      includeLinks: false,
      includeImages: false,
    }),
  )
  return {
    kind: 'read',
    url: probe.url,
    title: probe.title,
    markdown: typeof markdown === 'string' ? markdown : '',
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
