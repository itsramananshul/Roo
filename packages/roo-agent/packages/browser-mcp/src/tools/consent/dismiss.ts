import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { abortableDelay } from '../framework'
import { autoconsentInpageScript } from './autoconsent-bundle.macro' with {
  type: 'macro',
}
import { fallbackConsentExpression } from './fallback-rules'

/** Inlined at build time; see autoconsent-bundle.macro.ts. */
const AUTOCONSENT_SCRIPT: string = autoconsentInpageScript()

export type ConsentStatus =
  | 'dismissed'
  | 'hidden'
  | 'none'
  | 'failed'
  | 'frame'
  | 'unavailable'

export interface ConsentResult {
  status: ConsentStatus
  cmp?: string
  method?: 'autoconsent' | 'rules' | 'generic'
  clicks?: number
  detail?: string
}

export interface RunnerSnapshot {
  lifecycle?: string
  detectedCmps: string[]
  clicks: number
  messages: { type: string; [key: string]: unknown }[]
}

const POLL_MS = 250
/** autoconsent waits ~500ms between detection attempts. */
const DETECT_ATTEMPT_MS = 500
/** Extra room for running a detected CMP's opt-out steps. */
const OPT_OUT_ALLOWANCE_MS = 12_000

/** autoconsent found a CMP and is still working on it. */
const DETECTED_LIFECYCLES = new Set([
  'cmpDetected',
  'openPopupDetected',
  'runningOptOut',
])

const TERMINAL_LIFECYCLES = new Set([
  'nothingDetected',
  'done',
  'optOutSucceeded',
  'optOutFailed',
])

async function evaluate(
  session: ProtocolApi,
  expression: string,
): Promise<unknown> {
  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text,
    )
  }
  return result.result?.value
}

/** Interprets the runner state; null while autoconsent is still working. */
export function interpretAutoconsent(
  snapshot: RunnerSnapshot,
): ConsentResult | null {
  const byType = (type: string) =>
    snapshot.messages.find((message) => message.type === type)
  const done = byType('autoconsentDone')
  if (done) {
    return {
      status: done.isCosmetic ? 'hidden' : 'dismissed',
      cmp: String(done.cmp),
      method: 'autoconsent',
      clicks: Number(done.totalClicks ?? snapshot.clicks),
    }
  }
  const optOut = byType('optOutResult')
  if (optOut) {
    return {
      status: optOut.result ? 'dismissed' : 'failed',
      cmp: String(optOut.cmp),
      method: 'autoconsent',
      clicks: snapshot.clicks,
    }
  }
  const error = byType('autoconsentError')
  if (error) {
    return {
      status: 'failed',
      method: 'autoconsent',
      detail: JSON.stringify(error.details ?? null).slice(0, 300),
    }
  }
  if (snapshot.lifecycle && TERMINAL_LIFECYCLES.has(snapshot.lifecycle)) {
    if (snapshot.lifecycle === 'nothingDetected') {
      return { status: 'none', method: 'autoconsent' }
    }
    return {
      status: snapshot.lifecycle === 'optOutFailed' ? 'failed' : 'dismissed',
      cmp: snapshot.detectedCmps[0],
      method: 'autoconsent',
      clicks: snapshot.clicks,
    }
  }
  return null
}

/**
 * Refuses a cookie-consent banner in the page's main frame: autoconsent first
 * (reject / necessary-only), then the data rules in fallback-rules.ts.
 */
export async function dismissConsent(
  session: ProtocolApi,
  options: { detectRetries: number; signal?: AbortSignal },
): Promise<ConsentResult> {
  let autoResult: ConsentResult | null = null
  let lastSnapshot: RunnerSnapshot | null = null
  try {
    try {
      const present = await evaluate(
        session,
        'Boolean(window.__rooAutoconsent)',
      )
      if (!present) await evaluate(session, AUTOCONSENT_SCRIPT)
      await evaluate(
        session,
        `window.__rooAutoconsent.start(${JSON.stringify({ detectRetries: options.detectRetries })})`,
      )
      const startedAt = Date.now()
      // autoconsent waits for a DOM mutation between detection attempts, which
      // never comes on a settled page; give detection its own window.
      const detectDeadline =
        startedAt + (options.detectRetries + 2) * DETECT_ATTEMPT_MS
      const deadline =
        startedAt +
        options.detectRetries * DETECT_ATTEMPT_MS +
        OPT_OUT_ALLOWANCE_MS
      while (Date.now() < deadline) {
        await abortableDelay(POLL_MS, options.signal)
        const snapshot = (await evaluate(
          session,
          'window.__rooAutoconsent ? JSON.parse(JSON.stringify(window.__rooAutoconsent.state)) : null',
        )) as RunnerSnapshot | null
        if (!snapshot) break
        lastSnapshot = snapshot
        autoResult = interpretAutoconsent(snapshot)
        if (autoResult) break
        if (
          Date.now() > detectDeadline &&
          snapshot.detectedCmps.length === 0 &&
          !DETECTED_LIFECYCLES.has(snapshot.lifecycle ?? '')
        ) {
          autoResult = { status: 'none', method: 'autoconsent' }
          break
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      autoResult = {
        status: 'unavailable',
        method: 'autoconsent',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  } finally {
    // The tool has its answer; the page helper must not keep clicking later.
    await evaluate(
      session,
      'window.__rooAutoconsent && window.__rooAutoconsent.stop && window.__rooAutoconsent.stop()',
    ).catch(() => {})
  }

  if (
    autoResult &&
    (autoResult.status === 'dismissed' || autoResult.status === 'hidden')
  ) {
    return autoResult
  }

  const fallback = (await evaluate(session, fallbackConsentExpression()).catch(
    () => null,
  )) as ConsentResult | null
  if (fallback) return fallback
  if (autoResult) return autoResult
  // A CMP script is present but never showed an open popup (already answered).
  const cmp = lastSnapshot?.detectedCmps[0]
  return { status: 'none', ...(cmp && { cmp, method: 'autoconsent' as const }) }
}

export function describeConsent(result: ConsentResult): string {
  const cmp = result.cmp ? ` (${result.cmp})` : ''
  switch (result.status) {
    case 'dismissed':
      return `consent banner refused${cmp}`
    case 'hidden':
      return `consent banner hidden${cmp}; no reject option was offered`
    case 'frame':
      return `consent banner${cmp} is in a cross-origin frame; not dismissed`
    case 'failed':
      return `consent banner${cmp} found but not dismissed${result.detail ? `: ${result.detail}` : ''}`
    case 'unavailable':
      return `consent handling unavailable${result.detail ? `: ${result.detail}` : ''}`
    default:
      return 'no consent banner found'
  }
}
