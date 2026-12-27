/**
 * The pure, deterministic parts of `crawl`: reading the target description,
 * mapping requested field names onto the columns a list page offers, robots.txt
 * (RFC 9309), sitemaps, URL identity, wall detection and the run summary.
 * Nothing here touches the browser, the clock or the filesystem, so every rule
 * is unit-tested directly.
 */

import type { DetailPair, FieldCandidate } from './crawl-page'

const round = (value: number) => Math.round(value * 100) / 100

// ---------------------------------------------------------------------------
// Target description

/**
 * "every product: name, price, rating, url" -> ["name", "price", "rating", "url"].
 * Without a colon, a comma/"and" list is still read as field names; a plain
 * sentence yields no fields (every detected column is kept).
 */
export function parseTarget(target: string | undefined): string[] {
  if (!target) return []
  const text = target.trim()
  const afterColon = text.includes(':')
    ? text.slice(text.indexOf(':') + 1)
    : text
  if (!text.includes(':') && !/,/.test(text)) return []
  const names = afterColon
    .split(/,|;|\band\b|\n/)
    .map((part) =>
      part
        .trim()
        .replace(/^(?:the|its|their|each|every)\s+/i, '')
        .replace(/[.]+$/, '')
        .trim(),
    )
    .filter(
      (part) =>
        part.length > 0 && part.length <= 40 && part.split(/\s+/).length <= 4,
    )
  return [...new Set(names)]
}

// ---------------------------------------------------------------------------
// Field mapping

type FieldKind =
  | 'title'
  | 'price'
  | 'rating'
  | 'count'
  | 'url'
  | 'image'
  | 'date'
  | 'description'
  | 'generic'

const KIND_WORDS: ReadonlyArray<[FieldKind, RegExp]> = [
  ['price', /\b(price|cost|amount|fee|rate)\b/],
  ['rating', /\b(rating|stars?|score|rated)\b/],
  ['count', /\b(reviews?|review count|ratings count|votes|comments|count)\b/],
  ['url', /\b(url|link|href|permalink|page)\b/],
  ['image', /\b(image|img|photo|picture|thumbnail|thumb)\b/],
  ['date', /\b(date|published|posted|time|updated|created)\b/],
  ['description', /\b(description|summary|snippet|excerpt|details|blurb)\b/],
  ['title', /\b(name|title|product|heading|headline|item)\b/],
]

export function fieldKind(name: string): FieldKind {
  const key = normalizeWords(name)
  for (const [kind, pattern] of KIND_WORDS) {
    if (pattern.test(key)) return kind
  }
  return 'generic'
}

function normalizeWords(text: string): string {
  return text
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const PRICE =
  /(?:[$€£¥₹]|\b(?:usd|eur|gbp|inr|jpy|chf|cad|aud|sek|nok|dkk|pln|rs)\b)\s?\d|\d[\d.,]*\s?(?:[$€£¥₹]|\b(?:usd|eur|gbp|kr|zł|chf)\b)/i
const RATING =
  /^\s*(?:rated\s+)?\d(?:[.,]\d{1,2})?\s*(?:\/\s*(?:5|10)|out of\s*(?:5|10)|stars?|★)?(?:\s*stars?)?\s*$|[★☆]|\b\d(?:[.,]\d)?\s*(?:out of|\/)\s*(?:5|10)\b/i
const COUNT = /^\(?\d[\d,.]*\)?\s*(?:reviews?|ratings?|votes?|comments?)?$/i
const DATE =
  /\b\d{4}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}\b|\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/i

function share(
  samples: readonly string[],
  test: (value: string) => boolean,
): number {
  const present = samples.filter((value) => value !== '')
  if (present.length === 0) return 0
  return present.filter(test).length / present.length
}

function avgLength(samples: readonly string[]): number {
  const present = samples.filter((value) => value !== '')
  if (present.length === 0) return 0
  return present.reduce((sum, value) => sum + value.length, 0) / present.length
}

interface ScoreInput {
  /** Candidate name + selector + attribute, as words. */
  label: string
  attr: string
  samples: readonly string[]
  selector: string
}

const isLink = (attr: string) => attr === 'href' || attr === 'src'
const when = (test: boolean, points: number) => (test ? points : 0)

/**
 * Per-kind scoring: what the column's values look like (prices, ratings,
 * dates...) plus what its class/tag names say. 0 means "cannot be this".
 */
const KIND_SCORES: Readonly<Record<FieldKind, (input: ScoreInput) => number>> =
  {
    url: ({ attr, label, selector }) =>
      attr !== 'href'
        ? 0
        : 0.5 +
          when(/title|name|heading|h[1-6]\b/.test(label), 0.25) +
          when(selector === '.', 0.2),
    image: ({ attr }) => (attr === 'src' ? 0.75 : attr === 'content' ? 0.4 : 0),
    price: ({ attr, label, samples }) =>
      isLink(attr)
        ? 0
        : share(samples, (value) => PRICE.test(value)) * 0.8 +
          when(/price|cost|amount/.test(label), 0.2),
    rating: ({ attr, label, samples }) =>
      isLink(attr)
        ? 0
        : share(samples, (value) => RATING.test(value) && !PRICE.test(value)) *
            0.65 +
          when(/rating|stars?|score/.test(label), 0.3),
    count: ({ attr, label, samples }) =>
      isLink(attr)
        ? 0
        : share(samples, (value) => COUNT.test(value)) * 0.5 +
          when(/review|count|votes/.test(label), 0.4),
    date: ({ attr, label, samples }) =>
      isLink(attr)
        ? 0
        : share(samples, (value) => DATE.test(value)) * 0.7 +
          when(attr === 'datetime', 0.3) +
          when(/date|time|posted|published/.test(label), 0.2),
    title: ({ attr, label, samples }) => {
      if (attr !== 'text' && attr !== 'title' && attr !== 'aria-label') return 0
      if (share(samples, (value) => PRICE.test(value)) > 0.5) return 0
      const length = avgLength(samples)
      return (
        when(/\bh[1-6]\b|title|name|heading/.test(label), 0.45) +
        when(length >= 3 && length <= 160, 0.3) +
        when(attr === 'text', 0.1)
      )
    },
    description: ({ attr, label, samples }) =>
      attr !== 'text'
        ? 0
        : Math.min(0.6, avgLength(samples) / 200) +
          when(/desc|summary|snippet|excerpt|\bp\b/.test(label), 0.3),
    generic: () => 0,
  }

/** How well a candidate column fits a requested field (0 = not at all). */
function scoreCandidate(requested: string, candidate: FieldCandidate): number {
  const kind = fieldKind(requested)
  const label = normalizeWords(
    `${candidate.name} ${candidate.selector} ${candidate.attr ?? ''}`,
  )
  const words = normalizeWords(requested)
    .split(' ')
    .filter((word) => word.length > 1)
  // Every word of the requested name in the column's class/tag names.
  const labelHit =
    words.length > 0 && words.every((word) => label.includes(word))
  const base = KIND_SCORES[kind]({
    label,
    attr: candidate.attr ?? 'text',
    samples: candidate.samples,
    selector: candidate.selector,
  })
  const score =
    kind === 'generic'
      ? when(labelHit, 0.6)
      : base > 0
        ? base + when(labelHit, 0.175)
        : 0
  return round(Math.min(1, score * (0.5 + candidate.fill / 2)))
}

export interface FieldMapping {
  /** Requested field name, as the output column is named. */
  field: string
  selector?: string
  attr?: string
  /** The auto-detected column it came from. */
  column?: string
  confidence: number
  sample?: string
}

/**
 * Assigns each requested field the best-scoring candidate column, greedily
 * by score so two fields never share a column. Unmatched fields keep
 * confidence 0 (and, in list+detail mode, are looked up on detail pages).
 * With no requested fields, every candidate becomes a column as detected.
 */
export function mapFields(
  requested: readonly string[],
  candidates: readonly FieldCandidate[],
): FieldMapping[] {
  if (requested.length === 0) {
    return candidates
      .filter((candidate) => candidate.fill >= 0.4)
      .map((candidate) => ({
        field: candidate.name,
        selector: candidate.selector,
        ...(candidate.attr && { attr: candidate.attr }),
        column: candidate.name,
        confidence: round(candidate.fill),
        sample: candidate.samples.find(Boolean),
      }))
  }
  const scored: Array<{ field: string; index: number; score: number }> = []
  requested.forEach((field) => {
    candidates.forEach((candidate, index) => {
      const score = scoreCandidate(field, candidate)
      if (score >= 0.25) scored.push({ field, index, score })
    })
  })
  // Highest score first; ties break on request order then column order, so
  // the mapping is the same on every run.
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      requested.indexOf(a.field) - requested.indexOf(b.field) ||
      a.index - b.index,
  )
  const chosen = new Map<string, { index: number; score: number }>()
  const used = new Set<number>()
  for (const entry of scored) {
    if (chosen.has(entry.field) || used.has(entry.index)) continue
    chosen.set(entry.field, entry)
    used.add(entry.index)
  }
  // A url field may share the title's link: the title anchor's href is the item URL.
  return requested.map((field) => {
    const hit = chosen.get(field)
    if (!hit) return { field, confidence: 0 }
    const candidate = candidates[hit.index]
    return {
      field,
      selector: candidate.selector,
      ...(candidate.attr && { attr: candidate.attr }),
      column: candidate.name,
      confidence: hit.score,
      sample: candidate.samples.find(Boolean),
    }
  })
}

/** A link that by its place is the item's own: the item itself, or its title. */
const isTitleLink = (candidate: FieldCandidate) =>
  candidate.selector === '.' ||
  /title|name|heading|h[1-6]\b/.test(
    normalizeWords(`${candidate.name} ${candidate.selector}`),
  )

/**
 * Whether different items carry the same address in this link (their author,
 * their company). An item listed twice also repeats its address, but with the
 * same texts; for a title link most of them, as a counter may have moved on.
 */
function sharedByItems(
  link: FieldCandidate,
  candidates: readonly FieldCandidate[],
): boolean {
  const texts = candidates.filter(
    ({ attr, fill }) => (attr ?? 'text') === 'text' && fill >= 0.6,
  )
  const enough = isTitleLink(link) ? texts.length / 2 : 1
  const firstWith = new Map<string, number>()
  return link.samples.some((url, row) => {
    if (!url) return false
    const first = firstWith.get(url)
    if (first === undefined) {
      firstWith.set(url, row)
      return false
    }
    const different = texts.filter(
      ({ samples }) => samples[first] !== samples[row],
    ).length
    return different > 0 && different >= enough
  })
}

export interface ItemUrlColumn {
  selector: string
  attr: string
  /**
   * Only a guess: any link the items have. Further pages may still repeat it
   * for different items, so it does not decide alone what a duplicate is.
   */
  guessed?: true
}

/** The column that holds each item's own URL, for list+detail and dedupe. */
export function itemUrlColumn(
  mapping: readonly FieldMapping[],
  candidates: readonly FieldCandidate[],
): ItemUrlColumn | undefined {
  const links = candidates.filter((candidate) => candidate.attr === 'href')
  const usable = links.filter((link) => !sharedByItems(link, candidates))
  const columnOf = (link: FieldCandidate): ItemUrlColumn => ({
    selector: link.selector,
    attr: 'href',
    ...(!isTitleLink(link) && { guessed: true }),
  })
  for (const entry of mapping) {
    if (entry.attr !== 'href' || !entry.selector) continue
    const link = links.find(({ selector }) => selector === entry.selector)
    if (!link) return { selector: entry.selector, attr: 'href' }
    if (usable.includes(link)) return columnOf(link)
  }
  const filled = usable.filter((link) => link.fill >= 0.6)
  const preferred =
    filled.find((link) => link.selector === '.') ??
    filled.find(isTitleLink) ??
    filled[0]
  return preferred && columnOf(preferred)
}

// ---------------------------------------------------------------------------
// Detail pages

const DETAIL_SOURCES: Readonly<Record<FieldKind, readonly RegExp[]>> = {
  title: [/^name$/, /^headline$/, /^og:title$/, /^h1$/, /^title$/],
  price: [
    /^offers\.price$/,
    /^offers\.lowprice$/,
    /^product:price:amount$/,
    /^og:price:amount$/,
    /^price$/,
  ],
  rating: [/^aggregaterating\.ratingvalue$/, /^ratingvalue$/, /^rating$/],
  count: [
    /^aggregaterating\.(?:reviewcount|ratingcount)$/,
    /^(?:reviewcount|ratingcount)$/,
  ],
  url: [/^canonical$/, /^og:url$/, /^url$/],
  image: [/^image(?:\.url)?$/, /^og:image$/, /^image$/],
  date: [
    /^datepublished$/,
    /^article:published_time$/,
    /^datecreated$/,
    /^date$/,
  ],
  description: [/^description$/, /^og:description$/],
  generic: [],
}

/**
 * Picks a value for each requested field from a detail page's label/value
 * pairs: kind-specific schema.org/meta keys first, then a pair whose label
 * equals or contains the field name.
 */
export function mapDetailFields(
  requested: readonly string[],
  pairs: readonly DetailPair[],
): Record<string, string> {
  const result: Record<string, string> = {}
  const keyOf = (pair: DetailPair) => pair.key.toLowerCase().replace(/\s+/g, '')
  for (const field of requested) {
    const kind = fieldKind(field)
    let value: string | undefined
    for (const pattern of DETAIL_SOURCES[kind]) {
      value = pairs.find((pair) => pattern.test(keyOf(pair)))?.value
      if (value) break
    }
    if (!value) {
      const wanted = normalizeWords(field)
      const exact = pairs.find(
        (pair) =>
          normalizeWords(pair.key.split('.').pop() ?? pair.key) === wanted,
      )
      const contains = pairs.find(
        (pair) =>
          pair.source !== 'page' &&
          ` ${normalizeWords(pair.key)} `.includes(` ${wanted} `),
      )
      value = exact?.value ?? contains?.value
    }
    result[field] = value ?? ''
  }
  return result
}

/** Fields a detail page yields when none were requested. */
export const DEFAULT_DETAIL_FIELDS = [
  'title',
  'description',
  'price',
  'url',
] as const

// ---------------------------------------------------------------------------
// URLs, robots.txt and sitemaps

const TRACKING_PARAM =
  /^(?:utm_[a-z]+|fbclid|gclid|msclkid|mc_[a-z]+|_ga|ref_src)$/i

/**
 * URL identity for dedupe: no plain fragment, no tracking parameters,
 * lowercase host. Hash routes (#/..., #!/...) are part of the page address.
 */
export function normalizeUrl(raw: string, base?: string): string | undefined {
  let url: URL
  try {
    url = new URL(raw, base)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (!/^#!?\//.test(url.hash)) url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) url.searchParams.delete(key)
  }
  return url.href
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** The section a crawl stays in: the start URL's directory, or an explicit prefix. */
export function sectionPrefix(startUrl: string, explicit?: string): string {
  if (explicit) return explicit.startsWith('/') ? explicit : `/${explicit}`
  const path = new URL(startUrl).pathname
  return path.endsWith('/')
    ? path
    : path.slice(0, path.lastIndexOf('/') + 1) || '/'
}

export function inSection(
  url: string,
  startUrl: string,
  prefix: string,
): boolean {
  try {
    const target = new URL(url)
    return (
      target.origin === new URL(startUrl).origin &&
      target.pathname.startsWith(prefix)
    )
  } catch {
    return false
  }
}

interface RobotsRule {
  allow: boolean
  pattern: string
}

export interface RobotsPolicy {
  rules: RobotsRule[]
  crawlDelaySeconds?: number
  sitemaps: string[]
  /** RFC 9309: a 5xx or unreachable robots.txt means "disallow everything". */
  disallowAll?: boolean
}

/**
 * Parses robots.txt and keeps the group that applies to a generic browser
 * agent ("*"), plus Sitemap lines from anywhere in the file.
 */
export function parseRobots(text: string, agent = '*'): RobotsPolicy {
  const groups: Array<{
    agents: string[]
    rules: RobotsRule[]
    delay?: number
  }> = []
  const sitemaps: string[] = []
  let current:
    | { agents: string[]; rules: RobotsRule[]; delay?: number }
    | undefined
  let lastWasAgent = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const field = match[1].toLowerCase()
    const value = match[2].trim()
    if (field === 'sitemap') {
      if (value) sitemaps.push(value)
      continue
    }
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] }
        groups.push(current)
      }
      current.agents.push(value.toLowerCase())
      lastWasAgent = true
      continue
    }
    lastWasAgent = false
    if (!current) continue
    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow allows everything; it adds no rule.
      if (value)
        current.rules.push({ allow: field === 'allow', pattern: value })
    } else if (field === 'crawl-delay') {
      const delay = Number(value)
      if (Number.isFinite(delay) && delay >= 0) current.delay = delay
    }
  }
  const wanted = agent.toLowerCase()
  const specific = groups.filter(
    (group) => wanted !== '*' && group.agents.includes(wanted),
  )
  const chosen = specific.length
    ? specific
    : groups.filter((group) => group.agents.includes('*'))
  const delays = chosen
    .map((group) => group.delay)
    .filter((delay): delay is number => delay !== undefined)
  return {
    rules: chosen.flatMap((group) => group.rules),
    ...(delays.length && { crawlDelaySeconds: Math.max(...delays) }),
    sitemaps,
  }
}

/**
 * Whether a rule's path pattern matches from the start of `path`; `*` is any
 * text and a final `$` the end. Takes each part at its first place and never
 * goes back: as a regular expression, a site's rule with many stars would
 * take minutes and hold up the whole server.
 */
function robotsPatternMatches(pattern: string, path: string): boolean {
  const encoded = pattern.replace(/[^\x21-\x7e]/gu, (char) =>
    encodeURIComponent(char),
  )
  const anchored = encoded.endsWith('$')
  const parts = (anchored ? encoded.slice(0, -1) : encoded).split('*')
  const first = parts[0]
  if (!path.startsWith(first)) return false
  if (parts.length === 1) return !anchored || path === first
  const last = anchored ? (parts.pop() as string) : ''
  let at = first.length
  for (const part of parts.slice(1)) {
    const found = path.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  return path.length - last.length >= at && path.endsWith(last)
}

/**
 * RFC 9309 matching: the longest matching rule wins, and Allow wins a tie.
 * Paths compare with their query string, as crawlers request them.
 */
export function robotsAllows(policy: RobotsPolicy, url: string): boolean {
  if (policy.disallowAll) return false
  let path: string
  try {
    const parsed = new URL(url)
    path = `${parsed.pathname}${parsed.search}`
  } catch {
    return false
  }
  if (path === '/robots.txt') return true
  let best: RobotsRule | undefined
  for (const rule of policy.rules) {
    if (!robotsPatternMatches(rule.pattern, path)) continue
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule
    }
  }
  return best ? best.allow : true
}

export function robotsFromResponse(status: number, text: string): RobotsPolicy {
  if (status >= 200 && status < 300) return parseRobots(text)
  // 4xx (including 404): no restrictions. 5xx / unreachable: disallow all.
  if (status >= 400 && status < 500) return { rules: [], sitemaps: [] }
  return { rules: [], sitemaps: [], disallowAll: true }
}

/** <loc> entries of a sitemap or sitemap index (entities decoded). */
export function parseSitemap(xml: string): {
  urls: string[]
  sitemaps: string[]
} {
  const decode = (value: string) =>
    value
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .trim()
  const isIndex = /<sitemapindex\b/i.test(xml)
  const locs = [...xml.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map(
    (match) => decode(match[1]),
  )
  return isIndex ? { urls: [], sitemaps: locs } : { urls: locs, sitemaps: [] }
}

// ---------------------------------------------------------------------------
// Walls

export interface WallSignals {
  /** Where the page ended up. */
  url: string
  /** The address the crawl asked for. */
  requestedUrl: string
  title: string
  password: boolean
  itemCount: number
  status?: number
}

const SIGN_IN_SEGMENT =
  /\/(login|log-in|signin|sign-in|sign_in|auth|sso|session\/new|account\/login|users\/sign_in)(?=[/.]|$)/gi

function signInSegments(url: string): string[] {
  try {
    return [...new URL(url).pathname.matchAll(SIGN_IN_SEGMENT)].map((match) =>
      match[1].toLowerCase(),
    )
  } catch {
    return []
  }
}

/** A sign-in wall the crawl should stop at, or undefined. Conservative on purpose. */
export function detectLoginWall(signals: WallSignals): string | undefined {
  // A page asked for as /docs/auth/overview is no redirect to a sign-in page.
  const requested = signInSegments(signals.requestedUrl)
  if (signInSegments(signals.url).some((name) => !requested.includes(name))) {
    return `redirected to a sign-in page (${new URL(signals.url).pathname})`
  }
  if (signals.itemCount === 0 && signals.password) {
    return 'the page shows a sign-in form instead of content'
  }
  if (
    signals.itemCount === 0 &&
    (signals.status === 401 ||
      /^(?:sign in|log in|login|signin)\b/i.test(signals.title.trim()))
  ) {
    return `sign-in required (${signals.status === 401 ? 'HTTP 401' : `title "${signals.title.trim()}"`})`
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Rows, dedupe and summary

export interface CrawlRow {
  values: Record<string, string>
  /** Page the row was found on. */
  source: string
  /** Detail page URL for list+detail rows. */
  url?: string
  /** `url` may belong to other items too (ItemUrlColumn.guessed). */
  urlGuessed?: true
}

/** Dedupe key: the item URL when known for sure, else the row's values (and link). */
export function rowKey(row: CrawlRow, keyField?: string): string {
  if (keyField && row.values[keyField]) return `k:${row.values[keyField]}`
  const url = row.url && (normalizeUrl(row.url) ?? row.url)
  if (url && !row.urlGuessed) return `u:${url}`
  return `v:${JSON.stringify([
    ...Object.keys(row.values)
      .sort()
      .map((key) => row.values[key]),
    ...(url ? [url] : []),
  ])}`
}

export function dedupeRows(
  rows: readonly CrawlRow[],
  keyField?: string,
): CrawlRow[] {
  const seen = new Set<string>()
  const result: CrawlRow[] = []
  for (const row of rows) {
    const key = rowKey(row, keyField)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(row)
  }
  return result
}

/** Share of rows with a non-empty value, per column. */
export function fillRates(
  rows: readonly CrawlRow[],
  columns: readonly string[],
): Record<string, number> {
  const rates: Record<string, number> = {}
  for (const column of columns) {
    const filled = rows.filter(
      (row) => (row.values[column] ?? '') !== '',
    ).length
    rates[column] = rows.length ? round(filled / rows.length) : 0
  }
  return rates
}
