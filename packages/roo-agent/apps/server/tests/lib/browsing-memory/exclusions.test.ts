/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import {
  checkUrlEligibility,
  DEFAULT_EXCLUDED_DOMAINS,
  normalizeDomainEntry,
  normalizeDomainList,
} from '../../../src/lib/browsing-memory/exclusions'
import {
  PAGE_PROBE_EXPRESSION,
  readWithEvaluate,
} from '../../../src/lib/browsing-memory/page-reader'

const defaults = {
  excludedDomains: [...DEFAULT_EXCLUDED_DOMAINS],
  pausedHosts: [] as string[],
}

describe('checkUrlEligibility', () => {
  it('indexes an ordinary article and drops the fragment', () => {
    expect(
      checkUrlEligibility(
        'https://www.example.com/post?id=3#comments',
        defaults,
      ),
    ).toEqual({
      ok: true,
      host: 'www.example.com',
      url: 'https://www.example.com/post?id=3',
    })
  })

  it.each([
    'chrome://settings',
    'chrome-extension://abcdef/app.html',
    'chrome-untrusted://new-tab-page',
    'about:blank',
    'file:///Users/me/notes.txt',
    'data:text/html,hi',
    'not a url',
  ])('never indexes non-web pages: %s', (url) => {
    expect(checkUrlEligibility(url, defaults)).toEqual({
      ok: false,
      reason: 'not-web-page',
    })
  })

  it.each([
    'https://www.irs.gov/refunds',
    'https://hmrc.gov.uk/',
    'https://secure.chase.com/web/auth',
    'https://www.paypal.com/myaccount',
    'https://mychart.org/patient',
  ])('skips default bank/health/government domains: %s', (url) => {
    expect(checkUrlEligibility(url, defaults)).toMatchObject({
      ok: false,
      reason: 'excluded-domain',
    })
  })

  it('honours a site name typed with accents or non-Latin letters', () => {
    const settings = {
      excludedDomains: normalizeDomainList(['Bücher.de', 'пример.рф']),
      pausedHosts: [],
    }
    for (const url of ['https://www.bücher.de/konto', 'https://пример.рф/']) {
      expect(checkUrlEligibility(url, settings)).toMatchObject({
        ok: false,
        reason: 'excluded-domain',
      })
    }
    // The list keeps showing what the user typed.
    expect(settings.excludedDomains).toEqual(['bücher.de', 'пример.рф'])
  })

  it.each([
    ['Hindi', 'उदाहरण.भारत', 'https://उदाहरण.भारत/समाचार'],
    ['Thai', 'คุณ.ไทย', 'https://www.คุณ.ไทย/'],
    ['decomposed accents', 'bu\u0308cher.de', 'https://bücher.de/'],
    ['Persian with a joiner', 'نامه\u200cای.com', 'https://نامه\u200cای.com/'],
  ])('honours a site name in %s', (_script, typed, url) => {
    const settings = {
      excludedDomains: normalizeDomainList([typed]),
      pausedHosts: [],
    }
    expect(settings.excludedDomains).toEqual([typed.normalize('NFC')])
    expect(checkUrlEligibility(url, settings)).toMatchObject({
      ok: false,
      reason: 'excluded-domain',
    })
  })

  it('does not treat a lookalike as a subdomain', () => {
    expect(
      checkUrlEligibility('https://notchase.com/blog', defaults),
    ).toMatchObject({ ok: true })
    expect(
      checkUrlEligibility('https://government.example/', defaults),
    ).toMatchObject({ ok: true })
  })

  it('follows the user-edited list rather than the shipped defaults', () => {
    const edited = {
      excludedDomains: ['news.example'],
      pausedHosts: [],
    }
    // The user removed "gov" from the defaults: honoured.
    expect(checkUrlEligibility('https://www.irs.gov/', edited)).toMatchObject({
      ok: true,
    })
    expect(
      checkUrlEligibility('https://live.news.example/a', edited),
    ).toMatchObject({ ok: false, reason: 'excluded-domain' })
  })

  it('respects a per-site pause from the side panel', () => {
    expect(
      checkUrlEligibility('https://docs.example.org/x', {
        excludedDomains: [],
        pausedHosts: ['example.org'],
      }),
    ).toMatchObject({ ok: false, reason: 'paused-site' })
  })
})

describe('normalizeDomainEntry', () => {
  it.each([
    ['*.Gov', 'gov'],
    ['https://Bank.example.com/login', 'bank.example.com'],
    ['.chase.com', 'chase.com'],
    ['example.com:8443', 'example.com'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeDomainEntry(raw)).toBe(expected)
  })

  it('rejects junk and de-duplicates lists', () => {
    expect(normalizeDomainEntry('not a domain!')).toBeNull()
    expect(normalizeDomainList(['a.com', 'A.com', '', '*.a.com'])).toEqual([
      'a.com',
    ])
  })

  it('accepts underscores and bracketed IPv6 hosts Chromium opens', () => {
    expect(normalizeDomainEntry('my_shop.example.com')).toBe(
      'my_shop.example.com',
    )
    expect(normalizeDomainEntry('http://[::1]:8080/x')).toBe('[::1]')
    expect(normalizeDomainEntry('[::1]')).toBe('[::1]')
    expect(
      checkUrlEligibility('http://my_shop.example.com/a', {
        excludedDomains: ['my_shop.example.com'],
        pausedHosts: [],
      }),
    ).toMatchObject({ ok: false, reason: 'excluded-domain' })
    expect(
      checkUrlEligibility('http://[::1]/a', {
        excludedDomains: [],
        pausedHosts: ['[::1]'],
      }),
    ).toMatchObject({ ok: false, reason: 'paused-site' })
  })
})

interface FakeElement {
  tagName: string
  type?: string
  name?: string
  id?: string
  role?: string
  autocomplete?: string
  src?: string
  innerText?: string
  shadowRoot?: FakeRoot | null
  contentDocument?: FakeRoot | null
  getAttribute(name: string): string | null
}

interface FakeRoot {
  title?: string
  querySelector(selector: string): FakeElement | null
  querySelectorAll(selector: string): FakeElement[]
}

function fakeElement(
  tagName: string,
  props: Partial<Omit<FakeElement, 'tagName' | 'getAttribute'>> = {},
): FakeElement {
  return {
    tagName: tagName.toUpperCase(),
    ...props,
    getAttribute(name: string) {
      if (name === 'type') return this.type ?? null
      if (name === 'autocomplete') return this.autocomplete ?? null
      if (name === 'src') return this.src ?? null
      if (name === 'role') return this.role ?? null
      return null
    },
  }
}

function fakeRoot(elements: FakeElement[], title = 'Page'): FakeRoot {
  const matches = (el: FakeElement, selector: string): boolean => {
    const s = selector.trim()
    if (s === '*') return true
    if (s === 'input[type="password" i]')
      return el.tagName === 'INPUT' && el.type?.toLowerCase() === 'password'
    if (s === 'input, select')
      return el.tagName === 'INPUT' || el.tagName === 'SELECT'
    if (s === 'iframe[src]') return el.tagName === 'IFRAME' && !!el.src
    if (s === 'iframe') return el.tagName === 'IFRAME'
    if (s === 'article') return el.tagName === 'ARTICLE'
    if (s === 'main') return el.tagName === 'MAIN'
    if (s === '[role="main"]') return el.role === 'main'
    if (s.startsWith('#')) return el.id === s.slice(1)
    return false
  }
  const querySelectorAll = (selector: string) =>
    elements.filter((el) => matches(el, selector))
  return {
    title,
    querySelector: (selector) => querySelectorAll(selector)[0] ?? null,
    querySelectorAll,
  }
}

function runProbe(root: FakeRoot, url = 'https://example.com/page') {
  const run = new Function(
    'document',
    'location',
    `return ${PAGE_PROBE_EXPRESSION}`,
  ) as (doc: FakeRoot, location: { href: string }) => Record<string, unknown>
  return run(root, { href: url })
}

describe('PAGE_PROBE_EXPRESSION', () => {
  it('finds a password field in a same-origin iframe', () => {
    const frame = fakeRoot([
      fakeElement('input', { type: 'password', name: 'password' }),
    ])
    const top = fakeRoot([
      fakeElement('iframe', {
        src: 'https://example.com/login',
        contentDocument: frame,
      }),
    ])
    expect(runProbe(top).hasPassword).toBe(true)
  })

  it('finds a payment field in a same-origin iframe', () => {
    const frame = fakeRoot([fakeElement('input', { name: 'cardnumber' })])
    const top = fakeRoot([
      fakeElement('iframe', {
        src: 'https://example.com/pay',
        contentDocument: frame,
      }),
    ])
    expect(runProbe(top).hasPayment).toBe(true)
  })

  it('ignores Stripe invisible helper frames but still counts card frames', () => {
    const helperOnly = fakeRoot([
      fakeElement('iframe', {
        src: 'https://js.stripe.com/v3/m-outer-3437aaddcdf6922d623e172c2d6f9278.html',
      }),
      fakeElement('iframe', {
        src: 'https://js.stripe.com/v3/controller-abc123.html',
      }),
    ])
    expect(runProbe(helperOnly).hasPayment).toBe(false)

    const card = fakeRoot([
      fakeElement('iframe', {
        src: 'https://js.stripe.com/v3/elements-inner-card-123.html',
      }),
    ])
    expect(runProbe(card).hasPayment).toBe(true)

    const checkout = fakeRoot([
      fakeElement('iframe', {
        src: 'https://checkout.stripe.com/c/pay/cs_test_123',
      }),
    ])
    expect(runProbe(checkout).hasPayment).toBe(true)
  })

  it('reads every article instead of only the first when a page has several', () => {
    const article = (text: string) =>
      fakeElement('article', { innerText: `${text} `.repeat(120) })
    const top = fakeRoot([article('one'), article('two'), article('three')])
    expect(runProbe(top).mainSelector).toBeNull()

    const single = fakeRoot([article('only')])
    expect(runProbe(single).mainSelector).toBe('article')
  })

  it('finds password and payment fields in open shadow roots', () => {
    const login = fakeRoot([fakeElement('input', { type: 'password' })])
    const pay = fakeRoot([fakeElement('input', { autocomplete: 'cc-number' })])
    const top = fakeRoot([
      fakeElement('div', { shadowRoot: login }),
      fakeElement('div', { shadowRoot: pay }),
    ])
    const probe = runProbe(top)
    expect(probe.hasPassword).toBe(true)
    expect(probe.hasPayment).toBe(true)
  })
})

describe('readWithEvaluate (page probe decisions)', () => {
  const fakePage = (probe: Record<string, unknown>, markdown = '# Hi') => {
    const calls: string[] = []
    const evaluate = async (expression: string) => {
      calls.push(expression)
      return expression === PAGE_PROBE_EXPRESSION ? probe : markdown
    }
    return { calls, evaluate }
  }

  it('skips a page with a password field without reading its text', async () => {
    const page = fakePage({
      url: 'https://example.com/login',
      title: 'Sign in',
      hasPassword: true,
      hasPayment: false,
      mainSelector: null,
    })
    expect(
      await readWithEvaluate(page.evaluate, 'https://example.com/login'),
    ).toEqual({ kind: 'sensitive', reason: 'password-field' })
    expect(page.calls).toHaveLength(1)
  })

  it('skips a payment form', async () => {
    const page = fakePage({
      url: 'https://shop.example/checkout',
      title: 'Checkout',
      hasPassword: false,
      hasPayment: true,
      mainSelector: null,
    })
    expect(
      await readWithEvaluate(page.evaluate, 'https://shop.example/checkout'),
    ).toEqual({ kind: 'sensitive', reason: 'payment-form' })
  })

  it('reports a tab that navigated away during the settle delay', async () => {
    const page = fakePage({
      url: 'https://example.com/other',
      title: '',
      hasPassword: false,
      hasPayment: false,
      mainSelector: null,
    })
    expect(
      await readWithEvaluate(page.evaluate, 'https://example.com/first'),
    ).toEqual({ kind: 'navigated-away' })
  })

  it('gives up on a tab whose evaluate call is blocked by a dialog', async () => {
    const pending = readWithEvaluate(
      async () => new Promise(() => {}),
      'https://example.com/a',
      25,
    )
    const outcome = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve('hung'), 200)),
    ])
    expect(outcome).toEqual({ kind: 'unavailable' })
  })

  it('ignores a late rejection from an evaluate call that timed out', async () => {
    let reject: (error: Error) => void = () => {}
    const pending = readWithEvaluate(
      () =>
        new Promise((_, fail) => {
          reject = fail
        }),
      'https://example.com/a',
      25,
    )
    await expect(pending).resolves.toEqual({ kind: 'unavailable' })
    reject(new Error('tab closed'))
    await Bun.sleep(5)
  })

  it('reads markdown from the main root when the page has one', async () => {
    const page = fakePage(
      {
        url: 'https://example.com/a#top',
        title: 'Article',
        hasPassword: false,
        hasPayment: false,
        mainSelector: 'article',
      },
      'Body text',
    )
    expect(
      await readWithEvaluate(page.evaluate, 'https://example.com/a'),
    ).toEqual({
      kind: 'read',
      url: 'https://example.com/a#top',
      title: 'Article',
      markdown: 'Body text',
    })
    expect(page.calls[1]).toContain('"selector":"article"')
  })
})
