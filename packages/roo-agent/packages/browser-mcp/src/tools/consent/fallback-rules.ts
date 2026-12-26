/**
 * Data-only fallback for when autoconsent cannot run or detects nothing:
 * the common CMPs' "reject / necessary only" controls, then a generic
 * text match inside cookie/consent containers. Every entry prefers refusal;
 * nothing here ever clicks "accept".
 */
interface CmpRule {
  id: string
  /** Element whose presence identifies the CMP. */
  detect: string
  /** Reject/necessary-only controls, tried in order. */
  reject: string[]
  /** Open shadow root host the selectors live in. */
  shadowHost?: string
  /** The banner's buttons live in a cross-origin iframe the page cannot reach. */
  crossOriginFrame?: boolean
}

const CMP_RULES: readonly CmpRule[] = [
  {
    id: 'onetrust',
    detect: '#onetrust-banner-sdk, #onetrust-consent-sdk',
    reject: ['#onetrust-reject-all-handler', '.ot-pc-refuse-all-handler'],
  },
  {
    id: 'cookiebot',
    detect: '#CybotCookiebotDialog',
    reject: [
      '#CybotCookiebotDialogBodyButtonDecline',
      '#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll',
    ],
  },
  {
    id: 'didomi',
    detect: '#didomi-host, #didomi-notice',
    reject: [
      '#didomi-notice-disagree-button',
      '.didomi-continue-without-agreeing',
    ],
  },
  {
    id: 'quantcast',
    detect: '.qc-cmp2-container, #qc-cmp2-ui',
    reject: [
      '.qc-cmp2-summary-buttons button[mode="secondary"]',
      'button[aria-label="DISAGREE"]',
    ],
  },
  {
    id: 'trustarc',
    detect: '#truste-consent-track, #truste-consent-content',
    reject: ['#truste-consent-required'],
  },
  {
    id: 'usercentrics',
    detect: '#usercentrics-root, #usercentrics-cmp-ui',
    shadowHost: '#usercentrics-root',
    reject: [
      '[data-testid="uc-deny-all-button"]',
      'button[data-action-type="deny"]',
    ],
  },
  {
    id: 'sourcepoint',
    detect: '[id^="sp_message_container_"]',
    reject: [],
    crossOriginFrame: true,
  },
]

/** Containers that plausibly hold a cookie banner for the generic match. */
const GENERIC_CONTAINER_SELECTOR = [
  '[id*="cookie" i]',
  '[class*="cookie" i]',
  '[id*="consent" i]',
  '[class*="consent" i]',
  '[id*="gdpr" i]',
  '[class*="gdpr" i]',
  '[aria-label*="cookie" i]',
  '[aria-label*="consent" i]',
  '[aria-label*="privacy" i]',
].join(', ')

/** Whole-label patterns for refusal buttons (case-insensitive). */
export const REJECT_LABEL_PATTERNS: readonly string[] = [
  '^reject( all)?( cookies)?$',
  '^decline( all)?( cookies)?$',
  '^(deny|refuse)( all)?( cookies)?$',
  '^(use )?(only|strictly) (necessary|essential)( cookies)?( only)?$',
  '^(necessary|essential) (cookies )?only$',
  '^continue without (accepting|agreeing)$',
  '^(i )?do not (accept|agree)$',
  '^disagree$',
  '^alle ablehnen$',
  '^ablehnen$',
  '^nur notwendige( cookies)?$',
  '^tout refuser$',
  '^refuser$',
  '^continuer sans accepter$',
  '^rechazar( todo| todas)?$',
  '^rifiuta( tutto)?$',
  '^weigeren$',
  '^alles weigeren$',
]

/** Marks a container as part of the page itself, not a banner laid on it. */
const PAGE_CONTENT_SELECTOR = 'main, [role="main"], article, nav, h1'

/** What a banner's own words must mention before a generic refusal is pressed. */
const COOKIE_TEXT_PATTERN = 'cookie|traceurs'

/** In-page function source: applies the rules above; never clicks accept. */
export function fallbackConsentExpression(): string {
  const payload = JSON.stringify({
    cmps: CMP_RULES,
    container: GENERIC_CONTAINER_SELECTOR,
    patterns: REJECT_LABEL_PATTERNS,
    pageContent: PAGE_CONTENT_SELECTOR,
    cookieText: COOKIE_TEXT_PATTERN,
  })
  return `(() => {
    const rules = ${payload};
    const visible = (el) => {
      if (!el) return false;
      const rects = el.getClientRects();
      if (!rects.length) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0;
    };
    const root = (host) => host ? document.querySelector(host)?.shadowRoot ?? null : document;
    for (const cmp of rules.cmps) {
      const scope = root(cmp.shadowHost) ?? document;
      if (!document.querySelector(cmp.detect) && !scope.querySelector(cmp.detect)) continue;
      for (const selector of cmp.reject) {
        const el = scope.querySelector(selector);
        if (visible(el)) { el.click(); return { status: 'dismissed', cmp: cmp.id, method: 'rules' }; }
      }
      if (cmp.crossOriginFrame) return { status: 'frame', cmp: cmp.id, method: 'rules' };
    }
    const patterns = rules.patterns.map((p) => new RegExp(p, 'i'));
    const cookieText = new RegExp(rules.cookieText, 'i');
    // A class or id is not enough: "cookies" also names a browser feature, and
    // "consent" an app's access request or a form. Link text does not count,
    // because any page can link to its cookie policy.
    const aboutCookies = (container) => {
      const texts = document.createTreeWalker(container, 4);
      while (texts.nextNode()) {
        const node = texts.currentNode;
        if (cookieText.test(node.data) && !node.parentElement?.closest('a:not([role="button"]), script, style, noscript, template')) return true;
      }
      return false;
    };
    const isBanner = (el) =>
      el !== document.documentElement && el !== document.body &&
      !el.querySelector(rules.pageContent) && aboutCookies(el);
    const containers = [...document.querySelectorAll(rules.container)].filter((el) => visible(el) && isBanner(el)).slice(0, 40);
    for (const container of containers) {
      const buttons = container.querySelectorAll('button, [role="button"], a, input[type="button"], input[type="submit"]');
      for (const button of buttons) {
        const label = (button.innerText || button.value || button.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (label && label.length <= 60 && patterns.some((p) => p.test(label)) && visible(button)) {
          button.click();
          return { status: 'dismissed', cmp: 'generic', method: 'generic', label };
        }
      }
    }
    return null;
  })()`
}
