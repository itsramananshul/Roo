import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  abandonChallengeHandoff,
  challengeHandoffOf,
  describeSolverState,
  wasUserAsked,
} from './challenge-handoff'
import { formatFileChooserNote, pageUiOf } from './page-ui-notes'

/**
 * Human-verification (CAPTCHA / bot-check) detection for snapshot and read.
 *
 * The agent must never try to solve or bypass these; it should stop and hand
 * the tab to the user. Detection is deliberately conservative: many ordinary
 * pages load an invisible reCAPTCHA v3 badge, a hidden reCAPTCHA challenge
 * frame or Cloudflare's bot-management script, so only visible widgets,
 * challenge interstitials and explicit challenge markers count.
 */

export interface ChallengeFrame {
  src: string
  title?: string
  visible: boolean
  /** The widget's answer field is filled: the user has already passed it. */
  solved?: boolean
}

export interface ChallengeSignals {
  url: string
  title?: string
  /** First part of the page's visible text. */
  text?: string
  frames?: ChallengeFrame[]
  /** Ids/classes of known challenge containers present in the DOM. */
  markers?: string[]
}

export type ChallengeProvider =
  | 'reCAPTCHA'
  | 'hCaptcha'
  | 'Cloudflare Turnstile'
  | 'Cloudflare challenge page'
  | 'DataDome'
  | 'Arkose Labs (FunCaptcha)'
  | 'PerimeterX / HUMAN'

export interface ChallengeDetection {
  provider: ChallengeProvider
  /**
   * Shown to the agent outside the untrusted-content fence, so it must only
   * hold fixed words, never the page's own title, text or addresses.
   */
  evidence: string
}

const FRAME_RULES: ReadonlyArray<{
  provider: ChallengeProvider
  test: (url: URL) => boolean
}> = [
  {
    provider: 'reCAPTCHA',
    test: (url) =>
      /(^|\.)(google\.com|recaptcha\.net)$/.test(url.hostname) &&
      /\/recaptcha\/(api2|enterprise)\/(anchor|bframe)/.test(url.pathname) &&
      url.searchParams.get('size') !== 'invisible',
  },
  {
    provider: 'hCaptcha',
    test: (url) => /(^|\.)hcaptcha\.com$/.test(url.hostname),
  },
  {
    provider: 'Cloudflare Turnstile',
    test: (url) => url.hostname === 'challenges.cloudflare.com',
  },
  {
    provider: 'DataDome',
    test: (url) => /(^|\.)captcha-delivery\.com$/.test(url.hostname),
  },
  {
    provider: 'Arkose Labs (FunCaptcha)',
    test: (url) =>
      /(^|\.)(arkoselabs\.com|funcaptcha\.com)$/.test(url.hostname),
  },
]

const MARKER_RULES: Record<string, ChallengeProvider> = {
  // The full-page check loads this script in every language. Ordinary pages
  // behind Cloudflare load other scripts from /cdn-cgi/challenge-platform/.
  'script[src*="/orchestrate/chl_page/"]': 'Cloudflare challenge page',
  '#challenge-form': 'Cloudflare challenge page',
  '#challenge-running': 'Cloudflare challenge page',
  '#cf-challenge-running': 'Cloudflare challenge page',
  '#px-captcha': 'PerimeterX / HUMAN',
}

const CLOUDFLARE_TITLES = [
  /^just a moment\.\.\.$/i,
  /^attention required! \| cloudflare$/i,
  /^checking your browser/i,
]

const CLOUDFLARE_TEXT = [
  /verify you are human by completing the action below/i,
  /checking if the site connection is secure/i,
  /needs to review the security of your connection before proceeding/i,
  /checking your browser before accessing/i,
  /performing security verification/i,
]

/** Pure: decides from collected page signals whether a challenge is showing. */
export function detectChallenge(
  signals: ChallengeSignals,
): ChallengeDetection | null {
  for (const frame of signals.frames ?? []) {
    if (!frame.visible || frame.solved) continue
    let url: URL
    try {
      url = new URL(frame.src)
    } catch {
      continue
    }
    for (const rule of FRAME_RULES) {
      if (rule.test(url)) {
        return {
          provider: rule.provider,
          evidence: 'visible widget on the page',
        }
      }
    }
  }

  const title = (signals.title ?? '').trim()
  const text = signals.text ?? ''
  const cfTitle = CLOUDFLARE_TITLES.some((pattern) => pattern.test(title))
  const cfText = CLOUDFLARE_TEXT.find((pattern) => pattern.test(text))
  const markers = signals.markers ?? []
  const cloudflarePage =
    cfTitle ||
    Boolean(cfText) ||
    /__cf_chl_|\/cdn-cgi\/challenge-platform\/h\//.test(signals.url) ||
    markers.includes('script[src*="/orchestrate/chl_page/"]')
  for (const marker of markers) {
    const provider = MARKER_RULES[marker]
    if (!provider) continue
    // A form id is common on ordinary pages; only Cloudflare's own page
    // signals make it the Cloudflare check.
    if (marker === '#challenge-form' && !cloudflarePage) continue
    return { provider, evidence: `page element ${marker}` }
  }

  if (cfText && (cfTitle || /__cf_chl_/.test(signals.url))) {
    return {
      provider: 'Cloudflare challenge page',
      evidence: `page text "${cfText.source.replace(/\\/g, '')}"`,
    }
  }
  if (
    cfTitle &&
    /__cf_chl_|\/cdn-cgi\/challenge-platform\/h\//.test(signals.url)
  ) {
    return {
      provider: 'Cloudflare challenge page',
      evidence: 'page title and address',
    }
  }
  return null
}

export function formatChallengeNote(detection: ChallengeDetection): string {
  return `Human verification detected (${detection.provider}; ${detection.evidence}). Do not try to solve or get around it. Call ask_user with kind "takeover" so the user completes it in this tab, then continue.`
}

/** The same check after the user was already asked about it in this run. */
export function formatAskedChallengeNote(
  detection: ChallengeDetection,
): string {
  return `Human verification detected (${detection.provider}; ${detection.evidence}). Do not try to solve or get around it. The user was already asked about it in this run, so do not ask again: reach the goal another way (another page or source) or report it.`
}

/**
 * A tick-box widget stays on the page after it is solved; what changes is the
 * hidden field its answer goes into. The field empties when the answer expires.
 */
const ANSWER_FIELDS: ReadonlyArray<{ host: string; field: string }> = [
  {
    host: '(^|\\.)(google\\.com|recaptcha\\.net)$',
    field: 'textarea[name="g-recaptcha-response"]',
  },
  {
    host: '(^|\\.)hcaptcha\\.com$',
    field: 'textarea[name="h-captcha-response"]',
  },
]

/** Collected in the page; bounded so a hostile page cannot flood the result. */
const PROBE_EXPRESSION = `(() => {
  const solved = (frame) => {
    try {
      const host = new URL(frame.src).hostname;
      const rule = ${JSON.stringify(ANSWER_FIELDS)}.find((r) => new RegExp(r.host).test(host));
      // The closest ancestor that holds an answer field is this frame's widget.
      for (let el = rule && frame.parentElement; el; el = el.parentElement) {
        const fields = [...el.querySelectorAll(rule.field)];
        if (fields.length) return fields.every((field) => !!field.value);
      }
    } catch {}
    return false;
  };
  const frames = [];
  const visibleBox = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  for (const f of document.querySelectorAll('iframe')) {
    if (frames.length >= 40) break;
    frames.push({
      src: String(f.src || '').slice(0, 500),
      title: String(f.title || '').slice(0, 200),
      visible: visibleBox(f),
      solved: solved(f),
    });
  }
  // Turnstile draws its iframe in a closed shadow root, so the host element is
  // the only part page script can see.
  for (const w of document.querySelectorAll('.cf-turnstile')) {
    if (frames.length >= 40) break;
    if (!visibleBox(w)) continue;
    const scope = w.closest('form') || w.parentElement || document;
    const fields = [...scope.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]')];
    if (fields.length > 0 && fields.every((field) => !!field.value)) continue;
    frames.push({
      src: 'https://challenges.cloudflare.com/turnstile/v0/api.js',
      title: 'Cloudflare Turnstile',
      visible: true,
      solved: false,
    });
  }
  const visibleMarker = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hasAttribute('hidden') || n.hidden) return false;
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) <= 0.05) return false;
    }
    return true;
  };
  const markers = ${JSON.stringify(Object.keys(MARKER_RULES))}.filter((sel) => {
    try {
      const el = document.querySelector(sel);
      if (!el) return false;
      if (sel.startsWith('script')) return true;
      return visibleMarker(el);
    } catch { return false; }
  });
  return {
    title: String(document.title || '').slice(0, 200),
    text: String(document.body ? document.body.innerText : '').slice(0, 3000),
    frames,
    markers,
  };
})()`

/**
 * Best-effort: gathers signals with one Runtime.evaluate and runs the pure
 * detector. Any failure (fake session, blocked page, CSP) means "not detected".
 */
export async function probeChallenge(
  session: Pick<ProtocolApi, 'Runtime'>,
  url: string,
): Promise<ChallengeDetection | null> {
  try {
    const result = await session.Runtime.evaluate({
      expression: PROBE_EXPRESSION,
      returnByValue: true,
    })
    const value = result?.result?.value as Partial<ChallengeSignals> | undefined
    if (!value || typeof value !== 'object') return null
    return detectChallenge({
      url,
      title: typeof value.title === 'string' ? value.title : undefined,
      text: typeof value.text === 'string' ? value.text : undefined,
      frames: Array.isArray(value.frames) ? value.frames : undefined,
      markers: Array.isArray(value.markers) ? value.markers : undefined,
    })
  } catch {
    return null
  }
}

const CODE_FIELD = 'input[autocomplete~="one-time-code"]'
const PASSWORD_FIELD =
  'input[type="password"]:not([autocomplete~="new-password"])'

/** The fields of a sign-in, whichever of its steps shows. */
const SIGN_IN_FIELDS = `${PASSWORD_FIELD}, input[autocomplete~="username"], ${CODE_FIELD}`

/** Page script: whether a field that `selector` matches can be seen. */
const shows = (
  selector: string,
) => `[...document.querySelectorAll(${JSON.stringify(selector)})].some((el) => {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return box.width > 2 && box.height > 2 && style.visibility !== 'hidden' && Number(style.opacity) > 0.05;
      })`

/** Whether the page visibly asks to sign in. False when it cannot be read. */
export async function showsSignInForm(
  session: Pick<ProtocolApi, 'Runtime'>,
): Promise<boolean> {
  try {
    const { result } = await session.Runtime.evaluate({
      expression: shows(SIGN_IN_FIELDS),
      returnByValue: true,
    })
    return result.value === true
  } catch {
    return false
  }
}

export type SignInStep = 'code' | 'password' | 'username'

const SIGN_IN_STEPS: readonly unknown[] = [
  'code',
  'password',
  'username',
] satisfies SignInStep[]

/** Which step of a sign-in the page shows. Undefined when it cannot be read. */
export async function signInStep(
  session: Pick<ProtocolApi, 'Runtime'>,
): Promise<SignInStep | undefined> {
  try {
    const { result } = await session.Runtime.evaluate({
      expression: `(() => {
        if (${shows(CODE_FIELD)}) return 'code';
        if (${shows(PASSWORD_FIELD)}) return 'password';
        return ${shows(SIGN_IN_FIELDS)} ? 'username' : '';
      })()`,
      returnByValue: true,
    })
    return SIGN_IN_STEPS.includes(result.value)
      ? (result.value as SignInStep)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Notes snapshot and read put above page content: a human-verification
 * challenge, or a file chooser still waiting for `file_chooser`. Never throws.
 */
export async function pageAttentionNotes(
  session: BrowserSession,
  pageId: number,
  url: string,
  callerId?: string,
): Promise<{ notes: string[]; challenge?: ChallengeDetection }> {
  const notes: string[] = []
  let challenge: ChallengeDetection | null = null
  try {
    const { session: pageSession } = await session.pages.getSession(pageId)
    challenge = await probeChallenge(pageSession, url)
  } catch {
    challenge = null
  }
  let handoff = challengeHandoffOf(session, pageId)
  if (challenge) {
    const wasAsked = wasUserAsked(session, callerId, url, pageId)
    if (wasAsked) {
      notes.push(formatAskedChallengeNote(challenge))
    } else if (handoff?.state !== 'solving') {
      // While the user is at it, the solver state below says to wait.
      notes.push(formatChallengeNote(challenge))
    }
    if (
      handoff &&
      (handoff.state === 'solved' ||
        (handoff.state === 'unsolved' &&
          (!wasAsked || handoff.provider !== challenge.provider)))
    ) {
      // A solved hand-off was settled with no check showing, and an unsolved
      // one for another provider was a different check: this one is new. One
      // from an earlier run is over: this run may ask.
      abandonChallengeHandoff(session, pageId)
      handoff = undefined
    }
    const solver = describeSolverState(handoff, Date.now(), callerId)
    if (solver) notes.push(solver)
  } else if (handoff?.state === 'solving') {
    // The check may already be gone while the user finishes up in the tab.
    const solver = describeSolverState(handoff, Date.now(), callerId)
    if (solver) notes.push(solver)
  }
  const chooser = pageUiOf(session)?.pendingFileChooser(pageId)
  if (chooser) notes.push(formatFileChooserNote(chooser))
  return { notes, ...(challenge && { challenge }) }
}
