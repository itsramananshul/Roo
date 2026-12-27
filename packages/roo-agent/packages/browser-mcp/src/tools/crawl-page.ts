/**
 * In-page halves of the `crawl` tool.
 *
 * Same contract as extract-page.ts: each function is serialized with
 * toString() and run through Runtime.evaluate, so it may use DOM globals only
 * (no imports, no module scope). `inferSchemaInPage` receives extract's own
 * `extractInPage` as an argument, so list detection is exactly the `extract`
 * tool's auto/records machinery rather than a second implementation.
 */

import type {
  ExtractFieldSpec,
  ExtractPageResult,
  ExtractSpec,
} from './extract-page'

/** A column the list page could provide, with samples for field mapping. */
export interface FieldCandidate {
  name: string
  selector: string
  attr?: string
  /** First values, one per sampled item ('' when the item lacks it). */
  samples: string[]
  /** Share of sampled items with a non-empty value. */
  fill: number
}

export interface SchemaInference {
  itemSelector?: string
  itemCount: number
  candidates: FieldCandidate[]
  error?: string
}

/**
 * Finds the repeated items (extract's auto mode, or `itemSelector` when the
 * caller gave one) and lists every column they could yield: extract's text,
 * link and image leaves plus attribute leaves (aria-label, title, datetime,
 * data-*, ...) where ratings and dates often live.
 */
export function inferSchemaInPage(
  extractFn: (spec: ExtractSpec) => ExtractPageResult,
  spec: { itemSelector?: string; sampleSize: number; maxCellChars: number },
): SchemaInference {
  const ATTRS = [
    'aria-label',
    'title',
    'alt',
    'datetime',
    'content',
    'value',
    'data-rating',
    'data-score',
    'data-price',
    'data-id',
    'data-sku',
    'data-value',
  ]
  const MAX_LEAVES_PER_ITEM = 80
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const escapeIdent = (value: string): string => {
    const css = (globalThis as { CSS?: { escape?: (v: string) => string } }).CSS
    if (css?.escape) return css.escape(value)
    return value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`)
  }
  const signature = (element: Element) =>
    [
      element.tagName.toLowerCase(),
      ...Array.from(element.classList)
        .filter((name) => /^[a-zA-Z_-][\w-]*$/.test(name))
        .sort()
        .map(escapeIdent),
    ].join('.')

  let itemSelector = spec.itemSelector
  const candidates: FieldCandidate[] = []
  const seen = new Set<string>()
  const addCandidate = (name: string, field: ExtractFieldSpec) => {
    const key = `${field.selector ?? '.'}@${field.attr ?? 'text'}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({
      name,
      selector: field.selector ?? '.',
      ...(field.attr && { attr: field.attr }),
      samples: [],
      fill: 0,
    })
  }

  if (!itemSelector) {
    const auto = extractFn({
      mode: 'auto',
      maxRows: spec.sampleSize,
      maxCellChars: spec.maxCellChars,
    })
    const dataset = auto.datasets[0]
    if (!dataset) {
      return {
        itemCount: 0,
        candidates: [],
        error: auto.error ?? 'No repeated item structure found.',
      }
    }
    itemSelector = dataset.source
    for (const [name, field] of Object.entries(dataset.fields ?? {})) {
      addCandidate(name, field)
    }
  }

  let items: Element[]
  try {
    items = Array.from(document.querySelectorAll(itemSelector))
  } catch {
    return {
      itemCount: 0,
      candidates: [],
      error: `Invalid itemSelector: ${itemSelector}`,
    }
  }
  if (items.length === 0) {
    return {
      itemSelector,
      itemCount: 0,
      candidates: [],
      error: `No element matches ${itemSelector}.`,
    }
  }
  const sample = items.slice(0, spec.sampleSize)

  // Text/link/image leaves when the caller supplied the item selector.
  // Attribute leaves always: extract's auto mode only reads text/href/src.
  const counts = new Map<
    string,
    { count: number; field: ExtractFieldSpec; name: string }
  >()
  const tally = (
    local: Set<string>,
    selector: string,
    attr: string | undefined,
    name: string,
  ) => {
    const key = `${selector}@${attr ?? 'text'}`
    if (local.has(key)) return
    local.add(key)
    const entry = counts.get(key)
    if (entry) entry.count += 1
    else
      counts.set(key, {
        count: 1,
        field: { selector, ...(attr && { attr }) },
        name,
      })
  }
  const noteLeaves = (
    element: Element,
    path: string[],
    note: (attr: string | undefined, name: string) => void,
  ) => {
    const label =
      Array.from(element.classList)[0] ?? element.tagName.toLowerCase()
    const tag = element.tagName.toLowerCase()
    if (spec.itemSelector) {
      const own = Array.from(element.childNodes).some(
        (node) => node.nodeType === 3 && squash(node.textContent),
      )
      if (own) note(undefined, label)
      if (tag === 'a' && element.getAttribute('href'))
        note('href', `${label}_link`)
      if (tag === 'img' && element.getAttribute('src'))
        note('src', `${label}_image`)
    }
    for (const attr of ATTRS) {
      const value = squash(element.getAttribute(attr))
      if (value && value.length <= 200)
        note(attr, `${label}_${attr.replace(/^data-/, '')}`)
    }
    if (tag === 'a' && path.length === 0 && element.getAttribute('href')) {
      note('href', 'item_link')
    }
  }
  // Repeated identical paths cannot be re-selected; keep the first of each.
  const walkableChildren = (element: Element) => {
    const childSeen = new Set<string>()
    const result: Array<{ child: Element; sig: string }> = []
    for (const child of Array.from(element.children)) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/i.test(child.tagName))
        continue
      const sig = signature(child)
      if (childSeen.has(sig)) continue
      childSeen.add(sig)
      result.push({ child, sig })
    }
    return result
  }
  for (const item of sample) {
    const local = new Set<string>()
    const visit = (element: Element, path: string[], depth: number) => {
      if (local.size >= MAX_LEAVES_PER_ITEM || depth > 6) return
      const selector = path.length ? `:scope > ${path.join(' > ')}` : '.'
      noteLeaves(element, path, (attr, name) =>
        tally(local, selector, attr, name),
      )
      for (const { child, sig } of walkableChildren(element)) {
        visit(child, [...path, sig], depth + 1)
      }
    }
    visit(item, [], 0)
  }
  const threshold = Math.max(1, Math.ceil(sample.length * 0.4))
  for (const entry of counts.values()) {
    if (entry.count >= threshold) addCandidate(entry.name, entry.field)
  }

  // Samples come from extract's records mode, the same code the crawl uses
  // for every page, so what is shown in the mapping is what the rows hold.
  const fields: Record<string, ExtractFieldSpec> = {}
  candidates.forEach((candidate, index) => {
    fields[`c${index}`] = {
      selector: candidate.selector,
      ...(candidate.attr && { attr: candidate.attr }),
    }
  })
  const records = extractFn({
    mode: 'records',
    itemSelector,
    fields,
    maxRows: spec.sampleSize,
    maxCellChars: spec.maxCellChars,
  })
  const rows = records.datasets[0]?.rows ?? []
  candidates.forEach((candidate, index) => {
    candidate.samples = rows.map((row) => row[index] ?? '')
    candidate.fill = rows.length
      ? candidate.samples.filter((value) => value !== '').length / rows.length
      : 0
  })
  return {
    itemSelector,
    itemCount: items.length,
    candidates: candidates.filter((candidate) => candidate.fill > 0),
  }
}

export interface PaginationInfo {
  /** Absolute URL of the next page, when the page links one. */
  next?: string
  /** Absolute URLs of numbered page links, in page order. */
  numbered: string[]
  /** Text of a visible "Load more" control, when there is one. */
  loadMore?: string
  /** Every same-document link, for sitemap-mode section discovery. */
  links?: string[]
}

/**
 * Detects how a listing continues: rel=next, a "Next" link, numbered page
 * links, or a "Load more" button. Disabled controls do not count.
 */
export function paginationInPage(spec: {
  collectLinks: boolean
  itemSelector?: string
}): PaginationInfo {
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const inItem = (element: Element) => {
    if (!spec.itemSelector) return false
    try {
      return Boolean(element.closest(spec.itemSelector))
    } catch {
      return false
    }
  }
  const NEXT =
    /^(?:next|next page|next ›|next »|next →|›|»|→|>|>>|older|older posts|older entries|more results|weiter|nächste|suivant|siguiente|volgende)$/i
  const LOAD_MORE =
    /^(?:load|show|view|see) more\b|^more results$|^load next\b|^show next\b|^mehr (?:laden|anzeigen)$|^voir plus$|^cargar más$/i
  const usable = (href: string | null) =>
    href !== null &&
    href !== '' &&
    (!href.startsWith('#') || /^#!?\//.test(href)) &&
    !/^javascript:/i.test(href)
  const disabled = (element: Element) =>
    element.getAttribute('aria-disabled') === 'true' ||
    element.hasAttribute('disabled') ||
    /\bdisabled\b/.test(element.getAttribute('class') ?? '')
  const absolute = (href: string) => {
    try {
      return new URL(href, document.baseURI || location.href).href
    } catch {
      return undefined
    }
  }
  const hidden = (element: Element) => {
    if (element.closest('[hidden]')) return true
    const style = (element.getAttribute('style') ?? '').replace(/\s+/g, '')
    if (/display:none|visibility:hidden/.test(style)) return true
    const rects = (element as HTMLElement).getClientRects?.()
    const body = document.body?.getBoundingClientRect?.()
    const layout = body ? body.width > 0 || body.height > 0 : false
    return layout && rects !== undefined && rects.length === 0
  }

  const anchors = Array.from(document.querySelectorAll('a[href]'))
  const hrefOf = (element: Element) =>
    absolute(element.getAttribute('href') ?? '')
  const looksNext = (anchor: Element) => {
    const aria = squash(anchor.getAttribute('aria-label'))
    const text =
      squash(anchor.textContent) || aria || squash(anchor.getAttribute('title'))
    const marker = `${anchor.getAttribute('class') ?? ''} ${anchor.getAttribute('id') ?? ''}`
    return (
      NEXT.test(text) ||
      /^next\b/i.test(aria) ||
      (/(^|[\s_-])next([\s_-]|$)/i.test(marker) && !/prev/i.test(marker))
    )
  }
  const findNext = () => {
    const relNext = document.querySelector(
      'link[rel~="next"][href], a[rel~="next"][href]',
    )
    if (
      relNext &&
      usable(relNext.getAttribute('href')) &&
      !disabled(relNext) &&
      !inItem(relNext)
    )
      return hrefOf(relNext)
    const anchor = anchors.find(
      (candidate) =>
        usable(candidate.getAttribute('href')) &&
        !disabled(candidate) &&
        !hidden(candidate) &&
        !inItem(candidate) &&
        looksNext(candidate),
    )
    return anchor ? hrefOf(anchor) : undefined
  }
  const findNumbered = () => {
    const numbered = new Map<number, string>()
    for (const anchor of anchors) {
      const text = squash(anchor.textContent)
      if (
        !/^\d{1,4}$/.test(text) ||
        !usable(anchor.getAttribute('href')) ||
        inItem(anchor)
      )
        continue
      const container = anchor.closest(
        'nav,[role="navigation"],.pagination,.pager,.paging,.page-numbers,[class*="paginat"],[aria-label*="agination"]',
      )
      const url = container ? hrefOf(anchor) : undefined
      if (url && !numbered.has(Number(text))) numbered.set(Number(text), url)
    }
    return [...numbered.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, url]) => url)
  }
  const findLoadMore = (result: PaginationInfo) => {
    for (const control of Array.from(
      document.querySelectorAll(
        'button,[role="button"],a,input[type="button"]',
      ),
    )) {
      const text =
        squash(control.textContent) || squash(control.getAttribute('value'))
      if (
        !LOAD_MORE.test(text) ||
        disabled(control) ||
        hidden(control) ||
        inItem(control)
      )
        continue
      if (control.tagName === 'A' && usable(control.getAttribute('href'))) {
        // A real link labelled "Load more" is a next page, not a button.
        result.next ??= hrefOf(control)
        continue
      }
      result.loadMore = text.slice(0, 60)
      return
    }
  }
  const collectLinks = () => {
    const links = new Set<string>()
    for (const anchor of anchors) {
      if (!usable(anchor.getAttribute('href'))) continue
      const url = hrefOf(anchor)
      if (url) {
        let hash = ''
        try {
          hash = new URL(url).hash
        } catch {}
        links.add(/^#!?\//.test(hash) ? url : url.split('#')[0])
      }
      if (links.size >= 2000) break
    }
    return [...links]
  }

  const result: PaginationInfo = { numbered: findNumbered() }
  const next = findNext()
  if (next) result.next = next
  findLoadMore(result)
  if (spec.collectLinks) result.links = collectLinks()
  return result
}

/** Clicks the visible "Load more" control; returns false when it is gone. */
export function clickLoadMoreInPage(
  text: string,
  itemSelector?: string,
): boolean {
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const inItem = (element: Element) => {
    if (!itemSelector) return false
    try {
      return Boolean(element.closest(itemSelector))
    } catch {
      return false
    }
  }
  for (const control of Array.from(
    document.querySelectorAll('button,[role="button"],a,input[type="button"]'),
  )) {
    const label =
      squash(control.textContent) || squash(control.getAttribute('value'))
    if (label.slice(0, 60) !== text || inItem(control)) continue
    if (
      control.getAttribute('aria-disabled') === 'true' ||
      control.hasAttribute('disabled')
    ) {
      continue
    }
    ;(control as HTMLElement).scrollIntoView?.({ block: 'center' })
    ;(control as HTMLElement).click()
    return true
  }
  return false
}

/**
 * Resolves once more than `before` items match, or once the DOM has added no
 * elements for `quietMs` (the page is done loading what it will load), or at
 * `maxMs`: a page that never stops adding elements (a ticking clock, a live
 * feed) never goes quiet, and the crawl then reads what is there.
 */
export function waitForItemsInPage(spec: {
  selector: string
  before: number
  quietMs: number
  maxMs?: number
}): Promise<{ count: number; grew: boolean }> {
  const count = () => {
    try {
      return document.querySelectorAll(spec.selector).length
    } catch {
      return 0
    }
  }
  return new Promise((resolve) => {
    if (count() > spec.before) {
      resolve({ count: count(), grew: true })
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let cap: ReturnType<typeof setTimeout> | undefined
    let observer: MutationObserver | undefined
    const finish = () => {
      observer?.disconnect()
      if (timer) clearTimeout(timer)
      if (cap) clearTimeout(cap)
      const now = count()
      resolve({ count: now, grew: now > spec.before })
    }
    const arm = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(finish, spec.quietMs)
    }
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver((mutations) => {
        if (count() > spec.before) {
          finish()
          return
        }
        if (
          mutations.some((mutation) =>
            Array.from(mutation.addedNodes).some((node) => node.nodeType === 1),
          )
        ) {
          arm()
        }
      })
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      })
    }
    arm()
    if (spec.maxMs !== undefined) cap = setTimeout(finish, spec.maxMs)
  })
}

export interface PageStatus {
  url: string
  title: string
  /** HTTP status of the main document, when the browser reports it. */
  status?: number
  /** A visible password field is on the page. */
  password: boolean
  text: string
}

export function pageStatusInPage(): PageStatus {
  const entry = performance.getEntriesByType?.('navigation')?.[0] as
    | (PerformanceEntry & { responseStatus?: number })
    | undefined
  const password = Array.from(
    document.querySelectorAll('input[type="password"]'),
  ).some((input) => {
    const rects = (input as HTMLElement).getClientRects?.()
    const style = (input.getAttribute('style') ?? '').replace(/\s+/g, '')
    return (
      !/display:none/.test(style) &&
      (!rects || rects.length > 0 || !document.body?.getBoundingClientRect)
    )
  })
  const body = document.body as HTMLElement | null
  const text = (body?.innerText ?? body?.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return {
    url: location.href,
    title: document.title ?? '',
    ...(typeof entry?.responseStatus === 'number' &&
      entry.responseStatus > 0 && { status: entry.responseStatus }),
    password,
    text: text.slice(0, 2000),
  }
}

/** Fetches a same-origin text resource (robots.txt, sitemaps) with the page's network stack. */
export async function fetchTextInPage(spec: {
  url: string
  maxBytes: number
}): Promise<{
  status: number
  text: string
  contentType: string
  error?: string
}> {
  try {
    const response = await fetch(spec.url, {
      credentials: 'omit',
      redirect: 'follow',
    })
    const text = await response.text()
    return {
      status: response.status,
      text: text.slice(0, spec.maxBytes),
      contentType: response.headers.get('content-type') ?? '',
    }
  } catch (error) {
    return {
      status: 0,
      text: '',
      contentType: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export interface DetailPair {
  key: string
  value: string
  source: 'json-ld' | 'meta' | 'microdata' | 'label' | 'heading' | 'page'
}

/**
 * Label/value pairs a detail page offers, strongest sources first: JSON-LD
 * (schema.org), meta/OpenGraph, microdata, definition lists and two-column
 * tables, "Label: value" lines, then the main heading. The tool maps the
 * requested field names onto these deterministically.
 */
export function detailPairsInPage(spec: {
  maxCellChars: number
}): DetailPair[] {
  const pairs: DetailPair[] = []
  const MAX_PAIRS = 400
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const clip = (value: string) =>
    value.length > spec.maxCellChars ? value.slice(0, spec.maxCellChars) : value
  const add = (key: string, value: unknown, source: DetailPair['source']) => {
    if (pairs.length >= MAX_PAIRS) return
    const text = clip(
      squash(typeof value === 'string' ? value : String(value ?? '')),
    )
    if (!key || !text) return
    pairs.push({ key: clip(squash(key)), value: text, source })
  }

  const flatten = (value: unknown, prefix: string, depth: number) => {
    if (
      depth > 5 ||
      pairs.length >= MAX_PAIRS ||
      value === null ||
      value === undefined
    )
      return
    if (Array.isArray(value)) {
      if (value.every((item) => typeof item !== 'object' || item === null)) {
        add(prefix, value.join(', '), 'json-ld')
      } else {
        flatten(value[0], prefix, depth + 1)
      }
      return
    }
    if (typeof value === 'object') {
      for (const [key, inner] of Object.entries(
        value as Record<string, unknown>,
      )) {
        if (key === '@context') continue
        flatten(inner, prefix ? `${prefix}.${key}` : key, depth + 1)
      }
      return
    }
    add(prefix, value, 'json-ld')
  }
  // Main entities (Product, Article, ...) before breadcrumbs and sites.
  const rank = (item: { '@type'?: unknown }) =>
    /BreadcrumbList|WebSite|Organization|WebPage/.test(
      String(item?.['@type'] ?? ''),
    )
      ? 1
      : 0
  // The site's own name, description, address and logo are on every page and
  // are not the page's: keep them, but under the entity's name.
  const flattenItem = (item: unknown) => {
    const type = String((item as { '@type'?: unknown } | null)?.['@type'] ?? '')
    if (!/BreadcrumbList|WebSite|Organization/.test(type)) {
      flatten(item, '', 0)
      return
    }
    for (const [key, value] of Object.entries(item as object)) {
      if (key === '@context') continue
      const own = /^(?:name|description|url|image)$/.test(key)
      flatten(value, own ? `${type}.${key}` : key, 1)
    }
  }
  const graphOf = (parsed: unknown): unknown[] => {
    if (Array.isArray(parsed)) return parsed
    const graph = (parsed as { '@graph'?: unknown } | null)?.['@graph']
    return Array.isArray(graph) ? graph : [parsed]
  }
  const readJsonLd = () => {
    const items: unknown[] = []
    for (const script of Array.from(
      document.querySelectorAll('script[type="application/ld+json"]'),
    )) {
      try {
        items.push(...graphOf(JSON.parse(script.textContent ?? '')))
      } catch {
        // Malformed JSON-LD is common; ignore it.
      }
    }
    items.sort((a, b) => rank(a as object) - rank(b as object))
    for (const item of items) flattenItem(item)
  }
  const readMeta = () => {
    for (const meta of Array.from(document.querySelectorAll('meta[content]'))) {
      const key =
        meta.getAttribute('property') ??
        meta.getAttribute('name') ??
        meta.getAttribute('itemprop')
      if (key)
        add(
          key,
          meta.getAttribute('content'),
          meta.hasAttribute('itemprop') ? 'microdata' : 'meta',
        )
    }
    const canonical = document.querySelector(
      'link[rel="canonical"][href]',
    ) as HTMLLinkElement | null
    if (canonical?.href) add('canonical', canonical.href, 'meta')
  }
  const readMicrodata = () => {
    for (const element of Array.from(
      document.querySelectorAll('[itemprop]:not(meta)'),
    )) {
      const key = element.getAttribute('itemprop') ?? ''
      const value =
        element.getAttribute('content') ??
        (element.tagName === 'A'
          ? (element as HTMLAnchorElement).href
          : null) ??
        (element.tagName === 'IMG'
          ? (element as HTMLImageElement).src
          : null) ??
        element.textContent
      add(key, value, 'microdata')
    }
  }
  const readLabels = () => {
    for (const term of Array.from(document.querySelectorAll('dt'))) {
      const definition = term.nextElementSibling
      if (definition?.tagName === 'DD')
        add(
          squash(term.textContent).replace(/:$/, ''),
          definition.textContent,
          'label',
        )
    }
    for (const row of Array.from(document.querySelectorAll('tr'))) {
      const cells = Array.from(row.children).filter((cell) =>
        /^T[HD]$/.test(cell.tagName),
      )
      if (cells.length === 2)
        add(
          squash(cells[0].textContent).replace(/:$/, ''),
          cells[1].textContent,
          'label',
        )
    }
    for (const element of Array.from(
      document.querySelectorAll('li,p,div,span'),
    )) {
      if (element.children.length > 3) continue
      const text = squash(element.textContent)
      const match = /^([A-Za-z][A-Za-z ]{1,30}):\s+(.{1,300})$/.exec(text)
      if (match) add(match[1], match[2], 'label')
      if (pairs.length >= MAX_PAIRS) break
    }
  }
  readJsonLd()
  readMeta()
  readMicrodata()
  readLabels()
  const heading = document.querySelector('h1')
  if (heading) add('h1', heading.textContent, 'heading')
  add('title', document.title, 'page')
  add('url', location.href, 'page')
  return pairs
}
