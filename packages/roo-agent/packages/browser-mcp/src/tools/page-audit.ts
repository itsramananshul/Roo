import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/**
 * A Lighthouse-style accessibility and SEO audit built from the page's DOM and
 * accessibility tree. Lighthouse itself is Apache-2.0 but ships as a large
 * Node bundle that drives its own browser, so the key checks are implemented
 * here instead: `collectAuditFacts` gathers raw facts in one page script, and
 * the pure `auditFindings` turns facts plus AX nodes into findings.
 */

export type AuditCategory = 'accessibility' | 'seo'
export type AuditSeverity = 'error' | 'warning'

export interface AuditFinding {
  category: AuditCategory
  id: string
  severity: AuditSeverity
  message: string
  /** Up to a few example elements (selectors or short text). */
  examples?: string[]
  count?: number
}

export interface AuditFacts {
  url: string
  title: string
  lang: string
  metaDescription: string | null
  robots: string
  canonical: string[]
  viewport: string | null
  h1Count: number
  /** Heading levels in document order. */
  headings: number[]
  imagesWithoutAlt: string[]
  duplicateIds: string[]
  positiveTabindex: string[]
  framesWithoutTitle: string[]
  focusableAriaHidden: string[]
  lowContrast: { selector: string; ratio: number; required: number }[]
  unlabeledInputs: string[]
  genericLinkText: string[]
  uncrawlableLinks: string[]
  jsonLdErrors: string[]
  jsonLdCount: number
  status?: number
}

const MAX_EXAMPLES = 5

/**
 * Runs in the page (serialized and passed to gatherFacts): text whose colour
 * contrast against its effective background is below WCAG AA.
 */
function scanContrastFn(
  describe: (el: Element) => string,
  visible: (el: Element) => boolean,
  MAX: number,
): AuditFacts['lowContrast'] {
  const parse = (color: string): [number, number, number, number] | null => {
    const match = color.match(/rgba?\(([^)]+)\)/)
    if (!match?.[1]) return null
    const parts = match[1]
      .split(/[,\s/]+/)
      .filter(Boolean)
      .map(Number)
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1]
  }
  const luminance = ([r, g, b]: number[]) => {
    const channel = (v: number) => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }
    return (
      0.2126 * channel(r ?? 0) +
      0.7152 * channel(g ?? 0) +
      0.0722 * channel(b ?? 0)
    )
  }
  const background = (el: Element): number[] | null => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.backgroundImage && style.backgroundImage !== 'none') return null
      const color = parse(style.backgroundColor)
      if (color && color[3] >= 0.95) return color
      if (color && color[3] > 0.05) return null
    }
    return [255, 255, 255, 1]
  }
  const lowContrast: AuditFacts['lowContrast'] = []
  const walker = document.createTreeWalker(document.body ?? document, 4)
  const checked = new Set<Element>()
  let scanned = 0
  for (
    let text = walker.nextNode();
    text && scanned < 3000 && lowContrast.length < MAX;
    text = walker.nextNode()
  ) {
    const el = text.parentElement
    if (!el || checked.has(el) || !(text.textContent ?? '').trim()) continue
    checked.add(el)
    scanned++
    if (!visible(el)) continue
    const style = getComputedStyle(el)
    const fg = parse(style.color)
    const bg = background(el)
    if (!fg || !bg || fg[3] < 0.95) continue
    const l1 = luminance(fg)
    const l2 = luminance(bg)
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    const size = Number.parseFloat(style.fontSize)
    const bold = Number(style.fontWeight) >= 700
    const required = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5
    if (ratio < required) {
      lowContrast.push({
        selector: describe(el),
        ratio: Math.round(ratio * 100) / 100,
        required,
      })
    }
  }
  return lowContrast
}

/** Runs in the page; must stay self-contained (it is serialized). */
function gatherFacts(scanContrast: typeof scanContrastFn): AuditFacts {
  const MAX = 25
  const describe = (el: Element): string => {
    const id = el.id ? `#${el.id}` : ''
    const cls =
      typeof el.className === 'string' && el.className.trim()
        ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
        : ''
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
    return `<${el.tagName.toLowerCase()}${id}${cls}>${text ? ` "${text}"` : ''}`
  }
  const visible = (el: Element): boolean => {
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return false
    const style = getComputedStyle(el)
    return style.visibility !== 'hidden' && style.display !== 'none'
  }
  const take = (els: Iterable<Element>) => {
    const out: string[] = []
    for (const el of els) {
      out.push(describe(el))
      if (out.length >= MAX) break
    }
    return out
  }
  const meta = (name: string) =>
    document.querySelector(`meta[name="${name}" i]`)?.getAttribute('content') ??
    null

  const ids = new Map<string, number>()
  for (const el of document.querySelectorAll('[id]')) {
    ids.set(el.id, (ids.get(el.id) ?? 0) + 1)
  }

  const focusableSelector =
    'a[href],button,input:not([type=hidden]),select,textarea,[tabindex]:not([tabindex="-1"]),[contenteditable="true"]'

  const lowContrast = scanContrast(describe, visible, MAX)

  const labelled = (input: Element): boolean => {
    if (input.getAttribute('aria-label')?.trim()) return true
    if (input.getAttribute('aria-labelledby')) return true
    if (input.getAttribute('title')?.trim()) return true
    if (input.closest('label')) return true
    return Boolean(
      input.id &&
        document.querySelector(`label[for="${CSS.escape(input.id)}"]`),
    )
  }

  const jsonLdErrors: string[] = []
  const jsonLd = document.querySelectorAll('script[type="application/ld+json"]')
  for (const script of jsonLd) {
    try {
      const value = JSON.parse(script.textContent ?? '')
      const items = Array.isArray(value) ? value : [value]
      for (const item of items) {
        if (!item || typeof item !== 'object') {
          jsonLdErrors.push('a JSON-LD block is not an object')
        } else if (!('@context' in item) && !('@graph' in item)) {
          jsonLdErrors.push('a JSON-LD block has no @context')
        }
      }
    } catch (error) {
      jsonLdErrors.push(`invalid JSON-LD: ${String(error).slice(0, 80)}`)
    }
  }

  const GENERIC = new Set([
    'click here',
    'here',
    'more',
    'read more',
    'learn more',
    'link',
    'this',
    'go',
    'start',
    'click this',
  ])
  const nav = performance.getEntriesByType('navigation')[0] as
    | (PerformanceEntry & { responseStatus?: number })
    | undefined

  return {
    url: location.href,
    title: document.title,
    lang: document.documentElement.getAttribute('lang') ?? '',
    metaDescription: meta('description'),
    robots: [meta('robots'), meta('googlebot')].filter(Boolean).join(', '),
    canonical: [...document.querySelectorAll('link[rel="canonical" i]')].map(
      (link) => link.getAttribute('href') ?? '',
    ),
    viewport: meta('viewport'),
    h1Count: document.querySelectorAll('h1').length,
    headings: [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .filter(visible)
      .map((h) => Number(h.tagName[1])),
    imagesWithoutAlt: take(
      [...document.querySelectorAll('img:not([alt])')].filter(
        (img) => img.getAttribute('role') !== 'presentation' && visible(img),
      ),
    ),
    duplicateIds: [...ids]
      .filter(([, count]) => count > 1)
      .map(([id]) => id)
      .slice(0, MAX),
    positiveTabindex: take(
      [...document.querySelectorAll('[tabindex]')].filter(
        (el) => Number(el.getAttribute('tabindex')) > 0,
      ),
    ),
    framesWithoutTitle: take(
      [...document.querySelectorAll('iframe,frame')].filter(
        (frame) => !frame.getAttribute('title')?.trim() && visible(frame),
      ),
    ),
    focusableAriaHidden: take(
      [...document.querySelectorAll('[aria-hidden="true"]')].flatMap((el) =>
        [el, ...el.querySelectorAll(focusableSelector)].filter(
          (node) =>
            node.matches(focusableSelector) &&
            !node.hasAttribute('disabled') &&
            node.getAttribute('tabindex') !== '-1',
        ),
      ),
    ),
    lowContrast,
    unlabeledInputs: take(
      [
        ...document.querySelectorAll(
          'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),select,textarea',
        ),
      ].filter((input) => visible(input) && !labelled(input)),
    ),
    genericLinkText: take(
      [...document.querySelectorAll('a[href]')].filter((a) =>
        GENERIC.has(
          (a.textContent ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
        ),
      ),
    ),
    uncrawlableLinks: take(
      [...document.querySelectorAll('a')].filter((a) => {
        const href = a.getAttribute('href')
        if (href === null) return a.hasAttribute('onclick')
        return /^\s*javascript:/i.test(href)
      }),
    ),
    jsonLdErrors: jsonLdErrors.slice(0, MAX),
    jsonLdCount: jsonLd.length,
    ...(nav?.responseStatus ? { status: nav.responseStatus } : {}),
  }
}

export async function collectAuditFacts(
  session: ProtocolApi,
): Promise<AuditFacts> {
  const result = await session.Runtime.evaluate({
    expression: `(${gatherFacts.toString()})(${scanContrastFn.toString()})`,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails) {
    throw new Error(
      `audit script failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
    )
  }
  return result.result.value as AuditFacts
}

const NAMED_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'listbox',
  'image',
  'img',
])

function axValue(value: unknown): string {
  if (value && typeof value === 'object' && 'value' in value) {
    return String((value as { value: unknown }).value ?? '')
  }
  return ''
}

/** Interactive or image AX nodes with no accessible name. */
export function unnamedAxNodes(nodes: readonly AXNode[]): string[] {
  const out: string[] = []
  for (const node of nodes) {
    if (node.ignored) continue
    const role = axValue(node.role)
    if (!NAMED_ROLES.has(role)) continue
    if (axValue(node.name).trim()) continue
    out.push(
      `${role}${node.backendDOMNodeId ? ` (node ${node.backendDOMNodeId})` : ''}`,
    )
  }
  return out
}

function finding(
  category: AuditCategory,
  id: string,
  severity: AuditSeverity,
  message: string,
  examples?: readonly string[],
): AuditFinding {
  return {
    category,
    id,
    severity,
    message,
    ...(examples?.length && {
      examples: examples.slice(0, MAX_EXAMPLES),
      count: examples.length,
    }),
  }
}

/** Heading levels that skip down more than one level, as "h2 -> h4". */
export function headingSkips(levels: readonly number[]): string[] {
  const out: string[] = []
  for (let i = 1; i < levels.length; i++) {
    const prev = levels[i - 1] ?? 0
    const level = levels[i] ?? 0
    if (level > prev + 1) out.push(`h${prev} -> h${level}`)
  }
  return out
}

function accessibilityFindings(
  facts: AuditFacts,
  axNodes: readonly AXNode[],
): AuditFinding[] {
  const findings: AuditFinding[] = []
  if (!facts.lang.trim()) {
    findings.push(
      finding(
        'accessibility',
        'html-lang',
        'error',
        '<html> has no lang attribute.',
      ),
    )
  }
  if (!facts.title.trim()) {
    findings.push(
      finding(
        'accessibility',
        'document-title',
        'error',
        'The document has no <title>.',
      ),
    )
  }
  if (facts.imagesWithoutAlt.length) {
    findings.push(
      finding(
        'accessibility',
        'image-alt',
        'error',
        'Images without an alt attribute.',
        facts.imagesWithoutAlt,
      ),
    )
  }
  const unnamed = unnamedAxNodes(axNodes)
  if (unnamed.length) {
    findings.push(
      finding(
        'accessibility',
        'accessible-name',
        'error',
        'Controls or images with no accessible name.',
        unnamed,
      ),
    )
  }
  if (facts.unlabeledInputs.length) {
    findings.push(
      finding(
        'accessibility',
        'label',
        'error',
        'Form fields without a label.',
        facts.unlabeledInputs,
      ),
    )
  }
  if (facts.lowContrast.length) {
    findings.push(
      finding(
        'accessibility',
        'color-contrast',
        'error',
        'Text below the WCAG AA contrast ratio.',
        facts.lowContrast.map(
          (c) => `${c.selector} ${c.ratio}:1 (needs ${c.required}:1)`,
        ),
      ),
    )
  }
  const skips = headingSkips(facts.headings)
  if (skips.length) {
    findings.push(
      finding(
        'accessibility',
        'heading-order',
        'warning',
        'Heading levels skip.',
        skips,
      ),
    )
  }
  if (facts.duplicateIds.length) {
    findings.push(
      finding(
        'accessibility',
        'duplicate-id',
        'warning',
        'Duplicate id attributes.',
        facts.duplicateIds.map((id) => `#${id}`),
      ),
    )
  }
  if (facts.positiveTabindex.length) {
    findings.push(
      finding(
        'accessibility',
        'tabindex',
        'warning',
        'Elements with tabindex > 0 change the tab order.',
        facts.positiveTabindex,
      ),
    )
  }
  if (facts.framesWithoutTitle.length) {
    findings.push(
      finding(
        'accessibility',
        'frame-title',
        'error',
        'Frames without a title.',
        facts.framesWithoutTitle,
      ),
    )
  }
  if (facts.focusableAriaHidden.length) {
    findings.push(
      finding(
        'accessibility',
        'aria-hidden-focus',
        'error',
        'Focusable elements inside aria-hidden.',
        facts.focusableAriaHidden,
      ),
    )
  }
  const viewport = (facts.viewport ?? '').toLowerCase().replace(/\s/g, '')
  const maxScale = viewport.match(/maximum-scale=([\d.]+)/)?.[1]
  if (
    viewport.includes('user-scalable=no') ||
    viewport.includes('user-scalable=0') ||
    (maxScale !== undefined && Number(maxScale) < 5)
  ) {
    findings.push(
      finding(
        'accessibility',
        'meta-viewport',
        'error',
        'The viewport blocks zooming (user-scalable=no or maximum-scale < 5).',
      ),
    )
  }

  return findings
}

function seoFindings(facts: AuditFacts): AuditFinding[] {
  const findings: AuditFinding[] = []
  if (facts.status !== undefined && facts.status >= 400) {
    findings.push(
      finding(
        'seo',
        'http-status',
        'error',
        `The page returned HTTP ${facts.status}.`,
      ),
    )
  }
  const title = facts.title.trim()
  if (!title) {
    findings.push(finding('seo', 'title', 'error', 'No <title>.'))
  } else if (title.length > 60) {
    findings.push(
      finding(
        'seo',
        'title',
        'warning',
        `Title is ${title.length} chars; search results show about 60.`,
      ),
    )
  }
  const description = facts.metaDescription?.trim() ?? ''
  if (!description) {
    findings.push(
      finding('seo', 'meta-description', 'error', 'No meta description.'),
    )
  } else if (description.length < 50 || description.length > 160) {
    findings.push(
      finding(
        'seo',
        'meta-description',
        'warning',
        `Meta description is ${description.length} chars; aim for 50-160.`,
      ),
    )
  }
  if (/noindex/i.test(facts.robots)) {
    findings.push(
      finding(
        'seo',
        'is-crawlable',
        'error',
        `Robots meta blocks indexing (${facts.robots}).`,
      ),
    )
  }
  if (facts.canonical.length > 1) {
    findings.push(
      finding(
        'seo',
        'canonical',
        'error',
        'More than one canonical link.',
        facts.canonical,
      ),
    )
  } else if (facts.canonical[0] !== undefined) {
    try {
      new URL(facts.canonical[0], facts.url)
    } catch {
      findings.push(
        finding(
          'seo',
          'canonical',
          'error',
          `Canonical URL is invalid: ${facts.canonical[0]}`,
        ),
      )
    }
  }
  if (facts.h1Count === 0) {
    findings.push(finding('seo', 'h1', 'warning', 'No <h1>.'))
  } else if (facts.h1Count > 1) {
    findings.push(
      finding(
        'seo',
        'h1',
        'warning',
        `${facts.h1Count} <h1> elements; use one.`,
      ),
    )
  }
  if (!facts.viewport) {
    findings.push(
      finding(
        'seo',
        'viewport',
        'error',
        'No meta viewport; the page is not mobile friendly.',
      ),
    )
  }
  if (facts.genericLinkText.length) {
    findings.push(
      finding(
        'seo',
        'link-text',
        'warning',
        'Links with non-descriptive text.',
        facts.genericLinkText,
      ),
    )
  }
  if (facts.uncrawlableLinks.length) {
    findings.push(
      finding(
        'seo',
        'crawlable-anchors',
        'warning',
        'Links search engines cannot follow (javascript: or no href).',
        facts.uncrawlableLinks,
      ),
    )
  }
  if (facts.jsonLdErrors.length) {
    findings.push(
      finding(
        'seo',
        'structured-data',
        'error',
        'Structured data (JSON-LD) problems.',
        facts.jsonLdErrors,
      ),
    )
  }

  return findings
}

export function auditFindings(
  facts: AuditFacts,
  axNodes: readonly AXNode[],
  categories: readonly AuditCategory[] = ['accessibility', 'seo'],
): AuditFinding[] {
  return [
    ...(categories.includes('accessibility')
      ? accessibilityFindings(facts, axNodes)
      : []),
    ...(categories.includes('seo') ? seoFindings(facts) : []),
  ]
}

export function formatAudit(
  facts: AuditFacts,
  findings: readonly AuditFinding[],
  categories: readonly AuditCategory[],
): string {
  const lines = [`Audit of ${facts.url} (${categories.join(', ')}):`]
  for (const category of categories) {
    const own = findings.filter((f) => f.category === category)
    const errors = own.filter((f) => f.severity === 'error').length
    lines.push(
      `\n${category === 'seo' ? 'SEO' : 'Accessibility'}: ${own.length ? `${errors} error(s), ${own.length - errors} warning(s)` : 'no problems found by these checks'}`,
    )
    for (const item of own) {
      lines.push(
        `  [${item.severity}] ${item.id}: ${item.message}${item.count && item.count > MAX_EXAMPLES ? ` (${item.count})` : ''}`,
      )
      for (const example of item.examples ?? []) lines.push(`      ${example}`)
    }
  }
  if (categories.includes('seo')) {
    lines.push(
      `\nStructured data blocks: ${facts.jsonLdCount}. Not checked: robots.txt, hreflang, real-device rendering.`,
    )
  }
  return lines.join('\n')
}
