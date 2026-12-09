import { describe, expect, it } from 'bun:test'
import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import {
  type AuditFacts,
  auditFindings,
  formatAudit,
  headingSkips,
  unnamedAxNodes,
} from './page-audit'

const clean: AuditFacts = {
  url: 'https://example.test/',
  title: 'Example product page',
  lang: 'en',
  metaDescription:
    'An example page with a description long enough for search results.',
  robots: '',
  canonical: ['https://example.test/'],
  viewport: 'width=device-width, initial-scale=1',
  h1Count: 1,
  headings: [1, 2, 3, 2],
  imagesWithoutAlt: [],
  duplicateIds: [],
  positiveTabindex: [],
  framesWithoutTitle: [],
  focusableAriaHidden: [],
  lowContrast: [],
  unlabeledInputs: [],
  genericLinkText: [],
  uncrawlableLinks: [],
  jsonLdErrors: [],
  jsonLdCount: 1,
  status: 200,
}

const ax = (role: string, name = '', ignored = false): AXNode => ({
  nodeId: `${role}-${name}`,
  role: { type: 'role', value: role },
  name: { type: 'computedString', value: name },
  ignored,
  backendDOMNodeId: 5,
})

describe('auditFindings', () => {
  it('finds nothing on a clean page', () => {
    expect(auditFindings(clean, [ax('button', 'Buy')])).toEqual([])
  })

  it('reports accessibility problems', () => {
    const ids = auditFindings(
      {
        ...clean,
        lang: '',
        imagesWithoutAlt: ['<img.hero>'],
        lowContrast: [{ selector: '<p> "faint"', ratio: 2.1, required: 4.5 }],
        headings: [1, 3],
        viewport: 'width=device-width, user-scalable=no',
        focusableAriaHidden: ['<a> "x"'],
      },
      [ax('button'), ax('link', '', true), ax('textbox', 'Email')],
      ['accessibility'],
    ).map((f) => f.id)
    expect(ids).toEqual([
      'html-lang',
      'image-alt',
      'accessible-name',
      'color-contrast',
      'heading-order',
      'aria-hidden-focus',
      'meta-viewport',
    ])
  })

  it('reports SEO problems', () => {
    const findings = auditFindings(
      {
        ...clean,
        status: 404,
        title: 'x'.repeat(80),
        metaDescription: null,
        robots: 'noindex, nofollow',
        canonical: ['/a', '/b'],
        h1Count: 0,
        viewport: null,
        jsonLdErrors: ['invalid JSON-LD: SyntaxError'],
      },
      [],
      ['seo'],
    )
    expect(findings.map((f) => f.id)).toEqual([
      'http-status',
      'title',
      'meta-description',
      'is-crawlable',
      'canonical',
      'h1',
      'viewport',
      'structured-data',
    ])
    expect(findings.every((f) => f.category === 'seo')).toBe(true)
  })

  it('formats findings with examples and a count', () => {
    const facts = {
      ...clean,
      imagesWithoutAlt: Array.from({ length: 7 }, (_, i) => `<img#i${i}>`),
    }
    const text = formatAudit(facts, auditFindings(facts, []), [
      'accessibility',
      'seo',
    ])
    expect(text).toContain(
      '[error] image-alt: Images without an alt attribute. (7)',
    )
    expect(text).toContain('<img#i4>')
    expect(text).not.toContain('<img#i5>')
    expect(text).toContain('SEO: no problems found')
  })
})

describe('helpers', () => {
  it('finds heading skips', () => {
    expect(headingSkips([1, 2, 4, 2, 6])).toEqual(['h2 -> h4', 'h2 -> h6'])
  })

  it('names unnamed interactive AX nodes only', () => {
    expect(
      unnamedAxNodes([ax('button'), ax('generic'), ax('link', 'Home')]),
    ).toEqual(['button (node 5)'])
  })
})
