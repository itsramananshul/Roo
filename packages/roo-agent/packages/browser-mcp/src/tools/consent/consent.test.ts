import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import { autoconsentInpageScript } from './autoconsent-bundle.macro'
import { dismissConsent, interpretAutoconsent } from './dismiss'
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
  // A browser always adds <html> and <body>; linkedom does not.
  const { document, window } = parseHTML(
    /<html/i.test(html) ? html : `<html><body>${html}</body></html>`,
  )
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

  it('refuses a banner whose cookie text is outside its buttons', () => {
    const { clicked } = runFallback(
      '<div id="consent"><h2>Your privacy</h2><p>We use cookies for ads. See our <a href="/c">policy</a>.</p><button>Accept</button><a href="#">Decline</a></div>',
    )
    expect(clicked).toEqual(['Decline'])
  })

  it.each([
    [
      'an invitation on a page whose <html> has feature classes',
      '<html class="js cookies svg"><body><h2>Invitation from Sam</h2><button>Join</button><button>Decline</button><p>We use cookies.</p></body></html>',
    ],
    [
      'an app asking for access',
      '<div id="oauth-consent"><h2>Acme Calendar wants access to your account</h2><button>Deny</button><button>Allow</button><a href="/c">Cookie policy</a></div>',
    ],
    [
      'a consent form',
      '<form class="patient-consent-form"><h2>Consent to treatment</h2><button>Sign</button><button>Decline</button></form>',
    ],
    [
      'a page wrapper named after its cookie state',
      '<div class="cookies-unset"><main><button>Join</button><button>Decline</button></main><p>We use cookies.</p></div>',
    ],
  ])('leaves %s alone', (_, html) => {
    const { result, clicked } = runFallback(html)
    expect(clicked).toEqual([])
    expect(result).toBeNull()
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

  it('starts each run with fresh state', () => {
    const { document } = parseHTML('<html><body></body></html>')
    const fakeWindow: Record<string, unknown> = {
      location: { href: 'https://shop.test/' },
      top: null,
    }
    fakeWindow.top = fakeWindow
    const idle: Array<() => void> = []
    const previous = globalThis.requestIdleCallback
    const previousLocation = (globalThis as { location?: unknown }).location
    ;(
      globalThis as unknown as {
        requestIdleCallback: (callback: () => void) => number
      }
    ).requestIdleCallback = (callback) => {
      idle.push(callback)
      return idle.length
    }
    ;(globalThis as unknown as { location: unknown }).location = {
      href: 'https://shop.test/',
      ancestorOrigins: [],
    }
    try {
      new Function('window', 'document', autoconsentInpageScript())(
        fakeWindow,
        document,
      )
      const api = fakeWindow.__rooAutoconsent as {
        state: {
          messages: unknown[]
          detectedCmps: string[]
          clicks: number
          lifecycle?: string
        }
        start(options: { detectRetries: number }): void
        stop(): void
      }
      expect(typeof api.stop).toBe('function')
      api.state.messages.push({ type: 'autoconsentDone', cmp: 'Old' })
      api.state.detectedCmps = ['Old']
      api.state.clicks = 3
      api.state.lifecycle = 'done'
      api.start({ detectRetries: 1 })
      expect(api.state.detectedCmps).toEqual([])
      expect(api.state.clicks).toBe(0)
      expect(JSON.stringify(api.state.messages)).not.toContain('Old')
      expect(api.state.lifecycle).not.toBe('done')
      expect(idle).toHaveLength(1)
      api.stop()
      api.start({ detectRetries: 0 })
      expect(idle).toHaveLength(2)
    } finally {
      if (previous === undefined) {
        delete (
          globalThis as unknown as {
            requestIdleCallback?: (callback: () => void) => number
          }
        ).requestIdleCallback
      } else {
        globalThis.requestIdleCallback = previous
      }
      if (previousLocation === undefined) {
        delete (globalThis as { location?: unknown }).location
      } else {
        ;(globalThis as unknown as { location: unknown }).location =
          previousLocation
      }
    }
  })

  it('stops the page helper after the tool has its answer', async () => {
    const expressions: string[] = []
    const session = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => {
          expressions.push(expression)
          if (expression.includes('Boolean(window.__rooAutoconsent)')) {
            return { result: { value: true } }
          }
          if (expression.includes('window.__rooAutoconsent.state')) {
            return {
              result: {
                value: {
                  lifecycle: 'nothingDetected',
                  detectedCmps: [],
                  clicks: 0,
                  messages: [],
                },
              },
            }
          }
          return { result: { value: null } }
        },
      },
    }
    const result = await dismissConsent(session as never, { detectRetries: 1 })
    expect(result).toEqual({ status: 'none', method: 'autoconsent' })
    const startAt = expressions.findIndex((text) => text.includes('.start('))
    const stopAt = expressions.findIndex((text) =>
      text.includes('__rooAutoconsent.stop'),
    )
    expect(startAt).toBeGreaterThanOrEqual(0)
    expect(stopAt).toBeGreaterThan(startAt)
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
