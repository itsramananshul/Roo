/**
 * Pure parts of the `cite` tool (citations.ts): recognising identifiers,
 * turning Open Library records and web-page metadata into CSL-JSON (the
 * item format citeproc formats), and writing BibTeX. No network here.
 */

/** A CSL-JSON item (the subset this tool produces and reads). */
export interface CslName {
  family?: string
  given?: string
  literal?: string
}

export interface CslItem {
  id: string
  type: string
  title?: string
  author?: CslName[]
  editor?: CslName[]
  'container-title'?: string | string[]
  publisher?: string
  'publisher-place'?: string
  issued?: { 'date-parts'?: (number | string)[][]; literal?: string }
  accessed?: { 'date-parts': number[][] }
  volume?: string | number
  issue?: string | number
  page?: string
  DOI?: string
  ISBN?: string
  URL?: string
  edition?: string | number
  'number-of-pages'?: string | number
  [key: string]: unknown
}

export type CitationId =
  | { kind: 'doi'; value: string }
  | { kind: 'arxiv'; value: string }
  | { kind: 'isbn'; value: string }
  | { kind: 'url'; value: string }

const DOI_RE = /^10\.\d{4,9}\/\S+$/

/** ISBN-10 or ISBN-13 with a valid check digit. */
export function validIsbn(digits: string): boolean {
  if (/^\d{9}[\dX]$/.test(digits)) {
    const sum = [...digits].reduce(
      (acc, ch, i) => acc + (ch === 'X' ? 10 : Number(ch)) * (10 - i),
      0,
    )
    return sum % 11 === 0
  }
  if (/^\d{13}$/.test(digits)) {
    const sum = [...digits].reduce(
      (acc, ch, i) => acc + Number(ch) * (i % 2 === 0 ? 1 : 3),
      0,
    )
    return sum % 10 === 0
  }
  return false
}

/** Recognises a DOI, arXiv id, ISBN or URL, including their common URL and prefix forms. */
export function classifyId(raw: string): CitationId {
  const input = raw.trim()
  const doiUrl = /^(?:https?:\/\/)?(?:dx\.)?doi\.org\/(10\.\S+)$/i.exec(input)
  if (doiUrl) return { kind: 'doi', value: decodeURIComponent(doiUrl[1]) }
  const doiPrefixed = /^doi:\s*(10\.\S+)$/i.exec(input)
  if (doiPrefixed) return { kind: 'doi', value: doiPrefixed[1] }
  if (DOI_RE.test(input)) {
    const arxivDoi = /^10\.48550\/arxiv\.(.+)$/i.exec(input)
    if (arxivDoi) return { kind: 'arxiv', value: arxivDoi[1] }
    return { kind: 'doi', value: input }
  }
  const arxivUrl =
    /^(?:https?:\/\/)?(?:www\.)?(?:export\.)?arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?\/?(?:[?#].*)?$/i.exec(
      input,
    )
  if (arxivUrl) return { kind: 'arxiv', value: arxivUrl[1] }
  const arxivId =
    /^(?:arxiv:\s*)?(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i.exec(
      input,
    )
  if (arxivId) return { kind: 'arxiv', value: arxivId[1] }
  const isbn = /^(?:isbn(?:-1[03])?:?\s*)?([\d\s-]{9,17}[\dXx])$/i.exec(input)
  if (isbn) {
    const digits = isbn[1].replace(/[\s-]/g, '').toUpperCase()
    if (validIsbn(digits)) return { kind: 'isbn', value: digits }
    throw new Error(`${input} looks like an ISBN but its check digit is wrong.`)
  }
  if (/^https?:\/\//i.test(input)) return { kind: 'url', value: input }
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(input)) {
    return { kind: 'url', value: `https://${input}` }
  }
  throw new Error(
    `Cannot tell what "${input}" is: give a DOI (10.xxxx/...), an arXiv id, an ISBN or a URL.`,
  )
}

/** arXiv ids without the version suffix, for the arXiv DOI (10.48550/arXiv.<id>). */
export function arxivDoi(id: string): string {
  return `10.48550/arXiv.${id.replace(/v\d+$/, '')}`
}

/** "Doe, Jane", "Jane Q. Doe", or an organisation (literal). */
export function parseName(text: string): CslName {
  const name = text.replace(/\s+/g, ' ').trim()
  if (!name) return { literal: '' }
  if (name.includes(',')) {
    const [family, given] = name.split(',', 2).map((part) => part.trim())
    return given ? { family, given } : { literal: family }
  }
  const words = name.split(' ')
  if (
    words.length === 1 ||
    /\b(Inc|Ltd|LLC|University|Institute|Association|Society|Organization|Organisation|Agency|Department|Council|Foundation|Team|Staff|Press)\b/i.test(
      name,
    )
  ) {
    return { literal: name }
  }
  // Keep particles with the family name: "Ludwig van Beethoven".
  let split = words.length - 1
  while (
    split > 1 &&
    /^(van|von|der|den|de|del|della|da|di|du|la|le|ter|bin|al)$/i.test(
      words[split - 1],
    )
  ) {
    split--
  }
  return {
    given: words.slice(0, split).join(' '),
    family: words.slice(split).join(' '),
  }
}

function yearFrom(text: string | undefined): number | undefined {
  const match = text && /\b(1[5-9]\d\d|20\d\d)\b/.exec(text)
  return match ? Number(match[1]) : undefined
}

/** A date like "2024-03-05", "2024-03" or "March 5, 2024" as CSL date-parts. */
export function dateParts(
  text: string | undefined,
): CslItem['issued'] | undefined {
  if (!text) return undefined
  const iso = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?/.exec(text.trim())
  if (iso) {
    return {
      'date-parts': [[iso[1], iso[2], iso[3]].filter(Boolean).map(Number)],
    }
  }
  const parsed = Date.parse(text)
  if (!Number.isNaN(parsed)) {
    const date = new Date(parsed)
    return {
      'date-parts': [
        [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()],
      ],
    }
  }
  const year = yearFrom(text)
  return year ? { 'date-parts': [[year]] } : { literal: text }
}

export function todayParts(now = new Date()): { 'date-parts': number[][] } {
  return {
    'date-parts': [[now.getFullYear(), now.getMonth() + 1, now.getDate()]],
  }
}

interface OpenLibraryBook {
  title?: string
  subtitle?: string
  authors?: Array<{ name?: string }>
  publishers?: Array<{ name?: string }>
  publish_places?: Array<{ name?: string }>
  publish_date?: string
  number_of_pages?: number
  url?: string
}

/** Open Library's `jscmd=data` record → CSL book. */
export function openLibraryToCsl(isbn: string, book: OpenLibraryBook): CslItem {
  const item: CslItem = {
    id: `isbn-${isbn}`,
    type: 'book',
    title: book.subtitle ? `${book.title}: ${book.subtitle}` : book.title,
    ISBN: isbn,
  }
  const authors = (book.authors ?? [])
    .map((a) => a.name)
    .filter((n): n is string => !!n)
  if (authors.length) item.author = authors.map(parseName)
  const publisher = book.publishers?.[0]?.name
  if (publisher) item.publisher = publisher
  const place = book.publish_places?.[0]?.name
  if (place) item['publisher-place'] = place
  const year = yearFrom(book.publish_date)
  if (year) item.issued = { 'date-parts': [[year]] }
  if (book.number_of_pages) item['number-of-pages'] = book.number_of_pages
  return item
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n =
        code[1].toLowerCase() === 'x'
          ? Number.parseInt(code.slice(2), 16)
          : Number(code.slice(1))
      return Number.isFinite(n) && n > 0 && n < 0x110000
        ? String.fromCodePoint(n)
        : whole
    }
    return ENTITIES[code.toLowerCase()] ?? whole
  })
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(
    `\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  ).exec(tag)
  if (!match) return undefined
  return decodeEntities(match[2] ?? match[3] ?? match[4] ?? '').trim()
}

export interface PageMetadata {
  meta: Map<string, string[]>
  title?: string
  canonical?: string
  jsonLd: unknown[]
}

/** Collects <meta> name/property values, <title>, canonical link and JSON-LD blocks. */
export function readPageMetadata(html: string): PageMetadata {
  const head = html.slice(0, 2_000_000)
  const meta = new Map<string, string[]>()
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0]
    const key = (
      attribute(tag, 'name') ??
      attribute(tag, 'property') ??
      attribute(tag, 'itemprop')
    )?.toLowerCase()
    const content = attribute(tag, 'content')
    if (!key || !content) continue
    meta.set(key, [...(meta.get(key) ?? []), content])
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)
  const canonicalTag = [...head.matchAll(/<link\b[^>]*>/gi)]
    .map((m) => m[0])
    .find((tag) => /rel\s*=\s*["']?canonical/i.test(tag))
  const jsonLd: unknown[] = []
  for (const match of head.matchAll(
    /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const parsed = JSON.parse(match[1].trim())
      const graph = (parsed as { '@graph'?: unknown[] })['@graph']
      jsonLd.push(
        ...(Array.isArray(parsed)
          ? parsed
          : Array.isArray(graph)
            ? graph
            : [parsed]),
      )
    } catch {
      // Malformed JSON-LD is common; the meta tags still apply.
    }
  }
  return {
    meta,
    title: titleMatch
      ? decodeEntities(titleMatch[1].replace(/\s+/g, ' ').trim())
      : undefined,
    canonical: canonicalTag ? attribute(canonicalTag, 'href') : undefined,
    jsonLd,
  }
}

const ARTICLE_TYPES =
  /^(Article|NewsArticle|ScholarlyArticle|BlogPosting|Report|WebPage|TechArticle|Book)$/

function ldNames(value: unknown): string[] {
  if (!value) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(ldNames)
  if (typeof value === 'object' && 'name' in (value as object)) {
    const name = (value as { name?: unknown }).name
    return typeof name === 'string' ? [name] : []
  }
  return []
}

/** The DOI a scholarly page declares about itself, if any. */
export function pageDoi(page: PageMetadata): string | undefined {
  const candidates = [
    ...(page.meta.get('citation_doi') ?? []),
    ...(page.meta.get('dc.identifier') ?? []),
    ...(page.meta.get('prism.doi') ?? []),
    ...(page.meta.get('bepress_citation_doi') ?? []),
  ]
  for (const value of candidates) {
    const match = /(10\.\d{4,9}\/[^\s"<>]+)/.exec(value)
    if (match) return match[1]
  }
  return undefined
}

/** Web-page metadata (Highwire citation_*, Dublin Core, Open Graph, JSON-LD) → CSL. */
export function pageToCsl(
  page: PageMetadata,
  url: string,
  now = new Date(),
): CslItem {
  const first = (...keys: string[]) => {
    for (const key of keys) {
      const value = page.meta.get(key)?.[0]
      if (value) return value
    }
    return undefined
  }
  const ld = page.jsonLd.find(
    (node) =>
      node &&
      typeof node === 'object' &&
      [(node as { '@type'?: unknown })['@type']]
        .flat()
        .some((t) => typeof t === 'string' && ARTICLE_TYPES.test(t)),
  ) as Record<string, unknown> | undefined
  const journal = first('citation_journal_title', 'prism.publicationname')
  const title =
    first('citation_title', 'dc.title', 'og:title', 'twitter:title') ??
    (typeof ld?.headline === 'string' ? ld.headline : undefined) ??
    page.title
  const authorNames = [
    ...(page.meta.get('citation_author') ?? []),
    ...(page.meta.get('dc.creator') ?? []),
  ]
  if (authorNames.length === 0) authorNames.push(...ldNames(ld?.author))
  if (authorNames.length === 0) {
    const author = first(
      'author',
      'article:author',
      'parsely-author',
      'sailthru.author',
    )
    if (author && !/^https?:/i.test(author))
      authorNames.push(...author.split(/\s*(?:;|\band\b|&)\s*/))
  }
  const site =
    journal ??
    first('og:site_name', 'application-name') ??
    ldNames(ld?.publisher)[0]
  const date =
    first(
      'citation_publication_date',
      'citation_date',
      'citation_online_date',
      'dc.date',
      'article:published_time',
      'date',
      'pubdate',
      'publish-date',
    ) ?? (typeof ld?.datePublished === 'string' ? ld.datePublished : undefined)
  const item: CslItem = {
    id: `url-${url}`,
    type: journal ? 'article-journal' : 'webpage',
    title: title?.replace(/\s+/g, ' ').trim(),
    URL:
      page.canonical && /^https?:/i.test(page.canonical) ? page.canonical : url,
    accessed: todayParts(now),
  }
  const authors = [...new Set(authorNames.map((n) => n.trim()).filter(Boolean))]
  if (authors.length) item.author = authors.map(parseName)
  if (site) item['container-title'] = site
  const issued = dateParts(date)
  if (issued) item.issued = issued
  const volume = first('citation_volume')
  if (volume) item.volume = volume
  const issue = first('citation_issue')
  if (issue) item.issue = issue
  const firstPage = first('citation_firstpage')
  if (firstPage) {
    const lastPage = first('citation_lastpage')
    item.page = lastPage ? `${firstPage}-${lastPage}` : firstPage
  }
  const publisher = first('citation_publisher', 'dc.publisher')
  if (publisher) item.publisher = publisher
  return item
}

// ------------------------------------------------------------- BibTeX ----

const BIBTEX_TYPES: Record<string, string> = {
  'article-journal': 'article',
  'article-magazine': 'article',
  'article-newspaper': 'article',
  article: 'misc',
  book: 'book',
  chapter: 'incollection',
  'paper-conference': 'inproceedings',
  report: 'techreport',
  thesis: 'phdthesis',
  dataset: 'misc',
  webpage: 'misc',
  'post-weblog': 'misc',
}

function bibEscape(text: string): string {
  return text
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
    .replace(/<\/?[a-z][^>]*>/gi, '')
}

function bibNames(names: CslName[] | undefined): string | undefined {
  if (!names?.length) return undefined
  return names
    .map((n) =>
      n.literal
        ? `{${bibEscape(n.literal)}}`
        : [n.family, n.given]
            .filter(Boolean)
            .map((p) => bibEscape(p as string))
            .join(', '),
    )
    .join(' and ')
}

function issuedYear(item: CslItem): string | undefined {
  const year = item.issued?.['date-parts']?.[0]?.[0]
  return year !== undefined ? String(year) : undefined
}

/** A citation key like "smith2020deep": first author, year, first title word. */
export function bibtexKey(item: CslItem): string {
  const author = item.author?.[0]
  const name = (author?.family ?? author?.literal ?? 'anon')
    .normalize('NFKD')
    .replace(/[^A-Za-z]/g, '')
    .toLowerCase()
  const word =
    (item.title ?? '')
      .normalize('NFKD')
      .replace(/<[^>]+>/g, '')
      .split(/\s+/)
      .map((w) => w.replace(/[^A-Za-z]/g, '').toLowerCase())
      .find(
        (w) =>
          w.length > 3 &&
          !['the', 'from', 'with', 'into', 'about', 'this', 'that'].includes(w),
      ) ?? ''
  return `${name || 'anon'}${issuedYear(item) ?? ''}${word}`
}

export function toBibtex(item: CslItem): string {
  const type = BIBTEX_TYPES[item.type] ?? 'misc'
  const container = [item['container-title']].flat()[0]
  const fields: Array<[string, string | undefined]> = [
    ['author', bibNames(item.author)],
    ['editor', bibNames(item.editor)],
    ['title', item.title ? `{${bibEscape(item.title)}}` : undefined],
    [
      type === 'article'
        ? 'journal'
        : type === 'incollection' || type === 'inproceedings'
          ? 'booktitle'
          : 'howpublished',
      container && type !== 'book' ? bibEscape(container) : undefined,
    ],
    ['year', issuedYear(item)],
    ['volume', item.volume !== undefined ? String(item.volume) : undefined],
    ['number', item.issue !== undefined ? String(item.issue) : undefined],
    [
      'pages',
      item.page ? item.page.replace(/(\d)\s*[-–]\s*(\d)/, '$1--$2') : undefined,
    ],
    ['edition', item.edition !== undefined ? String(item.edition) : undefined],
    [
      type === 'techreport' ? 'institution' : 'publisher',
      item.publisher ? bibEscape(item.publisher) : undefined,
    ],
    [
      'address',
      item['publisher-place'] ? bibEscape(item['publisher-place']) : undefined,
    ],
    ['isbn', item.ISBN],
    ['doi', item.DOI],
    ['url', item.URL && !item.DOI ? item.URL : undefined],
  ]
  if (
    type === 'misc' &&
    item.type === 'article' &&
    /arxiv/i.test(`${item.publisher ?? ''}${item.DOI ?? ''}`)
  ) {
    const id = /arxiv\.(.+)$/i.exec(item.DOI ?? '')?.[1]
    if (id) {
      fields.push(['eprint', id], ['archivePrefix', 'arXiv'])
    }
  }
  const accessed = item.accessed?.['date-parts']?.[0]
  if (accessed && item.URL && !item.DOI) {
    fields.push([
      'urldate',
      accessed
        .map((part, i) =>
          i === 0 ? String(part) : String(part).padStart(2, '0'),
        )
        .join('-'),
    ])
  }
  const body = fields
    .filter((field): field is [string, string] => !!field[1])
    .map(([key, value]) => `  ${key} = {${value}}`)
    .join(',\n')
  return `@${type}{${bibtexKey(item)},\n${body}\n}`
}
