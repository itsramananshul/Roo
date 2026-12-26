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
