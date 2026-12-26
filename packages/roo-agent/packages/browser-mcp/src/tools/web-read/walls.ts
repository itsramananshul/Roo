/**
 * Data-driven detection of pages that are not the content the agent asked for:
 * CAPTCHA/bot challenges, login walls, paywalls and consent walls. The page
 * reports raw signals; classification is a pure function so it is testable.
 */

export type WallKind = 'captcha' | 'login' | 'paywall' | 'consent'

interface WallRule {
  id: string
  kind: WallKind
  /** Visible element matching this selector. */
  selector?: string
  /** Final page URL pattern. */
  url?: RegExp
  /** Document title pattern. */
  title?: RegExp
  /** Pattern over the first part of the page's visible text. */
  text?: RegExp
  /** Only count the rule when the page has at most this much visible text. */
  maxTextLength?: number
  /** The rule needs both its selector and its url; otherwise either one counts. */
  selectorAndUrl?: true
}

/**
 * A path that sign-in pages use, but articles about signing in too
 * (/docs/cli/login). Never in the query: ?back=/login is an ordinary page.
 */
const SIGN_IN_PATH = /^[^?]*\/(login|signin|sign-in|log-in)(\/|\?|#|$)/i

const WALL_RULES: readonly WallRule[] = [
  {
    id: 'recaptcha',
    kind: 'captcha',
    // size=invisible is only the badge in the corner: nobody has to solve it.
    selector:
      'iframe[src*="/recaptcha/"][src*="anchor"]:not([src*="size=invisible"]), iframe[title="reCAPTCHA"]:not([src*="size=invisible"])',
    maxTextLength: 4_000,
  },
  {
    id: 'hcaptcha',
    kind: 'captcha',
    selector: 'iframe[src*="hcaptcha.com"]',
    maxTextLength: 4_000,
  },
  {
    id: 'cloudflare-challenge',
    kind: 'captcha',
    selector:
      '#challenge-form, #challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]',
  },
  {
    id: 'cloudflare-title',
    kind: 'captcha',
    title: /^(just a moment|attention required!? \| cloudflare)/i,
  },
  {
    id: 'datadome',
    kind: 'captcha',
    selector: 'iframe[src*="captcha-delivery.com"]',
  },
  { id: 'perimeterx', kind: 'captcha', selector: '#px-captcha' },
  {
    id: 'google-sorry',
    kind: 'captcha',
    url: /^https:\/\/(www\.)?google\.[a-z.]+\/sorry\//i,
  },
  {
    id: 'human-check-text',
    kind: 'captcha',
    text: /verify (that )?you are (a )?human|are you a robot|unusual traffic from your (computer|network)|press (&|and) hold to confirm/i,
    maxTextLength: 3_000,
  },
  {
    id: 'bot-block-text',
    kind: 'captcha',
    text: /you(['\u2019]ve| have) been blocked by network security|you have been blocked|access to this page has been denied|request (was|has been) blocked|pardon our interruption/i,
    maxTextLength: 3_000,
  },
  {
    id: 'js-challenge-url',
    kind: 'captcha',
    url: /[?&](js_challenge=1|__cf_chl_[a-z_]+=)/i,
  },
  {
    id: 'login-url',
    kind: 'login',
    url: /^https?:\/\/[^/?#]+\/(authwall|i\/flow\/login|accounts\/login|uas\/login|checkpoint\/lg)(\/|\?|#|$)/i,
  },
  {
    id: 'login-path',
    kind: 'login',
    url: SIGN_IN_PATH,
    maxTextLength: 400,
  },
  {
    id: 'login-path-form',
    kind: 'login',
    url: SIGN_IN_PATH,
    selector:
      'input[type="password"], input[type="email"], input[type="tel"], input[autocomplete*="username"], input[name*="user" i], input[name*="login" i], input[name*="email" i]',
    selectorAndUrl: true,
    maxTextLength: 2_500,
  },
  {
    id: 'login-host',
    kind: 'login',
    url: /^https:\/\/(accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com)\//i,
  },
  {
    id: 'login-form',
    kind: 'login',
    selector: 'input[type="password"]',
    maxTextLength: 2_500,
  },
  {
    id: 'paywall-dom',
    kind: 'paywall',
    selector:
      '[class*="paywall" i], [id*="paywall" i], [data-testid*="paywall" i], .tp-modal, .piano-offer',
  },
  {
    id: 'consent-cmp',
    kind: 'consent',
    selector:
      '#onetrust-banner-sdk, #CybotCookiebotDialog, #didomi-notice, .qc-cmp2-container, #usercentrics-root, [id^="sp_message_container_"], #truste-consent-content',
  },
]

/** Visible "Log in"/"Sign in" control: the page looks logged out. */
const SIGN_IN_LABEL = /^(log ?in|sign ?in|sign up|join now)$/i

export interface PageSignals {
  url: string
  title: string
  contentType: string
  rootName: string
  textLength: number
  textSample: string
  matchedSelectors: string[]
  signInVisible: boolean
  notFreeJsonLd: boolean
  feedLinks: { href: string; type: string; title: string }[]
}

/** In-page expression returning PageSignals. */
export function pageSignalsExpression(): string {
  const selectorRules = WALL_RULES.filter((rule) => rule.selector).map(
    (rule) => ({ id: rule.id, selector: rule.selector }),
  )
  return `(() => {
    const rules = ${JSON.stringify(selectorRules)};
    const visible = (el) => {
      const rects = el.getClientRects();
      if (!rects.length) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    };
    // Choosing a new password (account settings) is not signing in.
    const setsPassword = (el) => {
      const form = el.closest('form');
      if (form && [...form.querySelectorAll('input[type="password"]')].filter(visible).length > 1) return true;
      const label = el.closest('label') || (el.id && [...document.querySelectorAll('label')].find((item) => item.getAttribute('for') === el.id));
      const names = ['autocomplete', 'placeholder', 'aria-label', 'name', 'id'].map((name) => el.getAttribute(name) || '');
      return /new|change|confirm|repeat/i.test([...names, label ? label.textContent : ''].join(' '));
    };
    const matched = [];
    for (const rule of rules) {
      try {
        const nodes = document.querySelectorAll(rule.selector);
        for (const node of nodes) { if (visible(node) && !(rule.id === 'login-form' && setsPassword(node))) { matched.push(rule.id); break; } }
      } catch {}
    }
    const body = document.body;
    const text = body ? body.innerText || '' : (document.documentElement ? document.documentElement.textContent || '' : '');
    let signInVisible = false;
    const controls = document.querySelectorAll('a, button, [role="button"]');
    for (let i = 0; i < controls.length && i < 400; i++) {
      const label = (controls[i].innerText || controls[i].getAttribute('aria-label') || '').trim();
      if (${SIGN_IN_LABEL}.test(label) && visible(controls[i])) { signInVisible = true; break; }
    }
    let notFreeJsonLd = false;
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      if (/"isAccessibleForFree"\\s*:\\s*(false|"false"|"False")/.test(script.textContent || '')) { notFreeJsonLd = true; break; }
    }
    const feedLinks = [...document.querySelectorAll('link[rel~="alternate"][type*="rss"], link[rel~="alternate"][type*="atom"], link[rel~="alternate"][type*="feed+json"]')]
      .slice(0, 10)
      .map((link) => ({ href: link.href, type: link.type, title: link.title || '' }));
    return {
      url: location.href,
      title: document.title || '',
      contentType: document.contentType || '',
      rootName: document.documentElement ? document.documentElement.nodeName : '',
      textLength: text.length,
      textSample: text.slice(0, 3000),
      matchedSelectors: matched,
      signInVisible,
      notFreeJsonLd,
      feedLinks,
    };
  })()`
}

export interface WallReport {
  blocked: 'captcha' | 'login' | null
  paywalled: boolean
  consent: boolean
  loggedOut: boolean
  matched: string[]
}

export function classifyWalls(signals: PageSignals): WallReport {
  const matched: string[] = []
  const kinds = new Set<WallKind>()
  for (const rule of WALL_RULES) {
    if (
      rule.maxTextLength !== undefined &&
      signals.textLength > rule.maxTextLength
    ) {
      continue
    }
    const selectorHit = signals.matchedSelectors.includes(rule.id)
    const urlHit = rule.url?.test(signals.url) ?? false
    const hit =
      (rule.selectorAndUrl ? selectorHit && urlHit : selectorHit || urlHit) ||
      (rule.title?.test(signals.title) ?? false) ||
      (rule.text?.test(signals.textSample) ?? false)
    if (hit) {
      matched.push(rule.id)
      kinds.add(rule.kind)
    }
  }
  if (signals.notFreeJsonLd) {
    matched.push('paywall-jsonld')
    kinds.add('paywall')
  }
  return {
    blocked: kinds.has('captcha')
      ? 'captcha'
      : kinds.has('login')
        ? 'login'
        : null,
    paywalled: kinds.has('paywall'),
    consent: kinds.has('consent'),
    loggedOut: signals.signInVisible || kinds.has('login'),
    matched,
  }
}
