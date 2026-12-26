import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import { autoconsentInpageScript } from './autoconsent-bundle.macro'
import { interpretAutoconsent } from './dismiss'
import {
  fallbackConsentExpression,
  REJECT_LABEL_PATTERNS,
} from './fallback-rules'

const fixture = (name: string) =>
  readFileSync(
    join(import.meta.dir, '..', 'web-read', 'fixtures', name),
    'utf8',
  )

/** Runs the fallback expression in linkedom with layout stubs; returns clicks. */
function runFallback(html: string) {
  const { document, window } = parseHTML(html)
  const clicked: string[] = []
  const proto = Object.getPrototypeOf(document.createElement('div'))
  let base = proto
  while (base && !Object.hasOwn(base, 'getAttribute')) {
    base = Object.getPrototypeOf(base)
  }
  base.getClientRects = () => [{}]
  for (const element of document.querySelectorAll('button, a')) {
    ;(element as unknown as { click: () => void }).click = () => {
      clicked.push(element.id || element.textContent || '')
    }
  }
  const run = new Function(
    'document',
    'getComputedStyle',
    'window',
    `return ${fallbackConsentExpression()}`,
  )
  const result = run(
    document,
    () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    window,
  )
  return { result, clicked }
}

describe('consent fallback rules', () => {
  it('refuses a OneTrust banner and never clicks accept', () => {
    const { result, clicked } = runFallback(fixture('article-consent.html'))
    expect(result).toEqual({
      status: 'dismissed',
      cmp: 'onetrust',
      method: 'rules',
    })
    expect(clicked).toEqual(['onetrust-reject-all-handler'])
  })

  it('matches refusal labels generically inside consent containers', () => {
    const { result, clicked } = runFallback(
      '<div class="cookie-notice"><button>Accept</button><button>Only necessary cookies</button></div>',
    )
    expect(result).toMatchObject({ status: 'dismissed', method: 'generic' })
    expect(clicked).toEqual(['Only necessary cookies'])
  })

  it('reports Sourcepoint frames instead of guessing', () => {
    const { result, clicked } = runFallback(
      '<div id="sp_message_container_123"><iframe src="https://cmp.example"></iframe></div>',
    )
    expect(result).toMatchObject({ status: 'frame', cmp: 'sourcepoint' })
    expect(clicked).toEqual([])
  })

  it('does nothing on pages without a banner', () => {
    expect(
      runFallback('<p>Hello</p><button>Accept all</button>').result,
    ).toBeNull()
  })

  it('has no pattern that matches an accept label', () => {
    const patterns = REJECT_LABEL_PATTERNS.map((p) => new RegExp(p, 'i'))
    for (const label of [
      'Accept',
      'Accept all',
      'I agree',
      'Allow all',
      'OK',
    ]) {
      expect(patterns.some((p) => p.test(label))).toBe(false)
    }
  })
})

describe('autoconsent runner', () => {
  it('interprets autoconsent results', () => {
    const base = { detectedCmps: [], clicks: 0, messages: [] }
    expect(interpretAutoconsent(base)).toBeNull()
    expect(
      interpretAutoconsent({ ...base, lifecycle: 'nothingDetected' }),
    ).toEqual({ status: 'none', method: 'autoconsent' })
    expect(
      interpretAutoconsent({
        ...base,
        messages: [
          { type: 'optOutResult', cmp: 'Didomi', result: true },
          {
            type: 'autoconsentDone',
            cmp: 'Didomi',
            isCosmetic: false,
            totalClicks: 2,
          },
        ],
      }),
    ).toEqual({
      status: 'dismissed',
      cmp: 'Didomi',
      method: 'autoconsent',
      clicks: 2,
    })
    expect(
      interpretAutoconsent({
        ...base,
        messages: [{ type: 'autoconsentDone', cmp: 'x', isCosmetic: true }],
      })?.status,
    ).toBe('hidden')
    expect(
      interpretAutoconsent({
        ...base,
        messages: [{ type: 'optOutResult', cmp: 'x', result: false }],
      })?.status,
    ).toBe('failed')
  })

  it('bundles autoconsent into a self-contained in-page script', () => {
    const script = autoconsentInpageScript()
    expect(script.length).toBeGreaterThan(100_000)
    expect(script).toContain('__rooAutoconsent')
    expect(script).not.toMatch(/^\s*import\s/m)
  })

  it('only lets the heuristics press a refusal, never OK or Accept', () => {
    const modes = [
      ...autoconsentInpageScript().matchAll(/heuristicMode:\s*["'`](\w+)/g),
    ].map((match) => match[1])
    expect(modes).toContain('reject')
    expect(modes).not.toContain('tier1')
    expect(modes).not.toContain('tier2')
  })
})
