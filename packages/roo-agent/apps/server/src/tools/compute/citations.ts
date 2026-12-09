/**
 * The `cite` tool: DOI, arXiv id, ISBN or URL → formatted citations.
 *
 * Metadata comes from free public services, queried with a generic
 * User-Agent and nothing about the user (net.ts):
 *   DOI    doi.org content negotiation (CSL-JSON; Crossref, DataCite, mEDRA),
 *          then the Crossref REST API as a fallback;
 *   arXiv  its DataCite DOI (10.48550/arXiv.<id>) the same way;
 *   ISBN   Open Library;
 *   URL    the page's own metadata (Highwire citation_*, Dublin Core, Open
 *          Graph, JSON-LD); a page that declares a DOI is cited by its DOI.
 * Formatting is local: citeproc-js with the bundled CSL styles
 * (csl-styles.ts) for APA, MLA, Chicago and ACS, and a local BibTeX writer.
 */

import CSL from 'citeproc'
import { z } from 'zod/v4'
import {
  arxivDoi,
  type CitationId,
  type CslItem,
  classifyId,
  openLibraryToCsl,
  pageDoi,
  pageToCsl,
  readPageMetadata,
  toBibtex,
} from './citation-data'
import {
  CSL_ACS,
  CSL_APA,
  CSL_CHICAGO,
  CSL_LOCALE_EN_US,
  CSL_MLA,
} from './csl-styles'
import { fetchJson, fetchPublicUrl, fetchText, LookupError } from './net'
import {
  type ComputeContext,
  type ComputeToolResult,
  errorText,
  fail,
} from './result'

export const CITATION_STYLES = [
  'apa',
  'mla',
  'chicago',
  'acs',
  'bibtex',
] as const
export type CitationStyle = (typeof CITATION_STYLES)[number]

const STYLE_XML: Record<Exclude<CitationStyle, 'bibtex'>, string> = {
  apa: CSL_APA,
  mla: CSL_MLA,
  chicago: CSL_CHICAGO,
  acs: CSL_ACS,
}

const STYLE_LABEL: Record<CitationStyle, string> = {
  apa: 'APA (7th ed.)',
  mla: 'MLA (9th ed.)',
  chicago: 'Chicago (18th ed., notes and bibliography)',
  acs: 'ACS',
  bibtex: 'BibTeX',
}

export const citeInput = z
  .object({
    ids: z
      .array(z.string().min(1).max(2000))
      .min(1)
      .max(20)
      .describe(
        'DOIs (10.1038/nature12373 or doi.org links), arXiv ids or links, ISBNs, or web page URLs.',
      ),
    styles: z
      .array(z.enum(CITATION_STYLES))
      .optional()
      .describe(
        'Which formats (default all five: apa, mla, chicago, acs, bibtex).',
      ),
    format: z
      .enum(['text', 'html'])
      .optional()
      .describe(
        'text (default) or html, which keeps the italics styles require for titles.',
      ),
  })
  .strict()

export type CiteInput = z.infer<typeof citeInput>

export const CITE_DESCRIPTION = `Turn a DOI, arXiv id, ISBN or URL into a correctly formatted citation in APA, MLA, Chicago, ACS and/or BibTeX (plus the in-text form). Use it whenever the user needs a reference, bibliography entry or works-cited line, instead of writing citations from memory: it looks up the real metadata (doi.org/Crossref, DataCite for arXiv, Open Library for ISBNs, the page's own metadata for URLs) and formats it with the official CSL styles. Up to 20 ids per call. Check the result for missing fields (some pages have no author or date) before pasting it.`

async function cslFromDoi(doi: string, signal?: AbortSignal): Promise<CslItem> {
  const negotiated = await fetchText(`https://doi.org/${encodeURI(doi)}`, {
    accept: 'application/vnd.citationstyles.csl+json',
    signal,
  })
  if (negotiated.status === 404)
    throw new LookupError(`DOI ${doi} does not exist.`, 404)
  if (negotiated.status >= 200 && negotiated.status < 300) {
    try {
      const item = JSON.parse(negotiated.body) as Record<string, unknown>
      if (item && typeof item === 'object' && item.title) {
        return normalizeCsl(item, doi)
      }
    } catch {
      // Not CSL-JSON (some registration agencies answer HTML); fall back.
    }
  }
  const crossref = await fetchJson<{ message?: Record<string, unknown> }>(
    `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
    { signal },
  )
  const message = crossref.message
  if (!message) throw new LookupError(`No metadata found for DOI ${doi}.`)
  return normalizeCsl(message, doi)
}

/**
 * Crossref answers both content negotiation and its REST API with its own
 * type names ("journal-article") and many extra fields (reference lists,
 * "source": "Crossref", which MLA would print as a database). Keep the
 * bibliographic fields and map the types to CSL's.
 */
const CROSSREF_TYPES: Record<string, string> = {
  'journal-article': 'article-journal',
  'book-chapter': 'chapter',
  'book-section': 'chapter',
  'book-part': 'chapter',
  'proceedings-article': 'paper-conference',
  'posted-content': 'article',
  'reference-entry': 'entry',
  monograph: 'book',
  'edited-book': 'book',
  'reference-book': 'book',
  dissertation: 'thesis',
  'report-component': 'report',
}

const KEPT_FIELDS = [
  'type',
  'title',
  'author',
  'editor',
  'container-title',
  'collection-title',
  'publisher',
  'publisher-place',
  'issued',
  'volume',
  'issue',
  'page',
  'DOI',
  'URL',
  'ISBN',
  'ISSN',
  'edition',
  'genre',
  'number',
  'version',
  'event-title',
  'event-place',
]

export function normalizeCsl(
  raw: Record<string, unknown>,
  doi: string,
): CslItem {
  const item: CslItem = { id: `doi-${doi}`, type: 'article' }
  for (const key of KEPT_FIELDS) {
    let value = raw[key]
    if (value === undefined || value === null || value === '') continue
    if (
      (key === 'title' ||
        key === 'container-title' ||
        key === 'ISBN' ||
        key === 'ISSN') &&
      Array.isArray(value)
    ) {
      value = value[0]
    }
    item[key] = value
  }
  if (!item.issued)
    item.issued = (raw.published ??
      raw['published-print'] ??
      raw['published-online']) as CslItem['issued']
  item.type = CROSSREF_TYPES[String(raw.type)] ?? String(raw.type ?? 'article')
  item.DOI = (raw.DOI as string | undefined) ?? doi
  return item
}

async function cslFromIsbn(
  isbn: string,
  signal?: AbortSignal,
): Promise<CslItem> {
  const data = await fetchJson<
    Record<string, Parameters<typeof openLibraryToCsl>[1]>
  >(
    `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`,
    { signal },
  )
  const book = data[`ISBN:${isbn}`]
  if (!book?.title)
    throw new LookupError(`Open Library has no book with ISBN ${isbn}.`)
  return openLibraryToCsl(isbn, book)
}

async function cslFromUrl(
  url: string,
  signal?: AbortSignal,
): Promise<{ item: CslItem; via?: string }> {
  const page = await fetchPublicUrl(url, signal)
  if (page.status >= 400) {
    throw new LookupError(
      `The page answered HTTP ${page.status}; it may need a login or block automated requests.`,
    )
  }
  if (!/html|xml/i.test(page.contentType)) {
    throw new LookupError(
      `The URL is ${page.contentType || 'not a web page'}, not an HTML page with citation metadata.`,
    )
  }
  const metadata = readPageMetadata(page.body)
  const doi = pageDoi(metadata)
  if (doi) {
    try {
      return {
        item: await cslFromDoi(doi, signal),
        via: `the page's DOI ${doi}`,
      }
    } catch {
      // Fall through to the page's own metadata.
    }
  }
  return { item: pageToCsl(metadata, page.url) }
}

async function resolveItem(
  id: CitationId,
  signal?: AbortSignal,
): Promise<{ item: CslItem; source: string }> {
  switch (id.kind) {
    case 'doi':
      return {
        item: await cslFromDoi(id.value, signal),
        source: `DOI ${id.value} (doi.org)`,
      }
    case 'arxiv': {
      const doi = arxivDoi(id.value)
      return {
        item: await cslFromDoi(doi, signal),
        source: `arXiv ${id.value} (DataCite DOI ${doi})`,
      }
    }
    case 'isbn':
      return {
        item: await cslFromIsbn(id.value, signal),
        source: `ISBN ${id.value} (Open Library)`,
      }
    case 'url': {
      const { item, via } = await cslFromUrl(id.value, signal)
      return {
        item,
        source: via ? `${id.value} via ${via}` : `${id.value} (page metadata)`,
      }
    }
  }
}

/** Formats one item with citeproc: the bibliography entry and the in-text citation. */
export function formatWithCsl(
  item: CslItem,
  style: Exclude<CitationStyle, 'bibtex'>,
  format: 'text' | 'html' = 'text',
): { entry: string; inText: string } {
  const key = 'item'
  const engine = new CSL.Engine(
    {
      retrieveLocale: () => CSL_LOCALE_EN_US,
      retrieveItem: () => ({ ...item, id: key }),
    },
    STYLE_XML[style],
    'en-US',
  )
  engine.setOutputFormat(format)
  engine.updateItems([key])
  const bibliography = engine.makeBibliography()
  const entry = bibliography ? bibliography[1].join('').trim() : ''
  const inText = engine.makeCitationCluster([{ id: key }])
  const clean = (text: string) =>
    format === 'text'
      ? text
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
          .trim()
      : text.replace(/\s+/g, ' ').trim()
  return { entry: clean(entry), inText: clean(inText) }
}

function missingFields(item: CslItem): string[] {
  const missing: string[] = []
  if (!item.title) missing.push('title')
  if (!item.author?.length && !item.editor?.length) missing.push('author')
  if (!item.issued) missing.push('date')
  return missing
}

export async function runCite(
  args: CiteInput,
  ctx: ComputeContext,
): Promise<ComputeToolResult> {
  const styles = args.styles?.length ? args.styles : [...CITATION_STYLES]
  const format = args.format ?? 'text'
  const blocks: string[] = []
  let failures = 0
  for (const raw of args.ids) {
    try {
      const id = classifyId(raw)
      const { item, source } = await resolveItem(id, ctx.signal)
      const lines = [`## ${raw}`, `Source: ${source}`]
      const missing = missingFields(item)
      if (missing.length) {
        lines.push(
          `Note: the metadata has no ${missing.join(', ')}; check the source and fill it in by hand if the style needs it.`,
        )
      }
      for (const style of styles) {
        if (style === 'bibtex') {
          lines.push(`${STYLE_LABEL.bibtex}:\n${toBibtex(item)}`)
          continue
        }
        const { entry, inText } = formatWithCsl(item, style, format)
        // Chicago notes-bibliography cites in footnotes, not in the text.
        const inTextLabel = style === 'chicago' ? 'Footnote' : 'In-text'
        lines.push(
          `${STYLE_LABEL[style]}:\n${entry}\n${inTextLabel}: ${inText}`,
        )
      }
      blocks.push(lines.join('\n'))
    } catch (error) {
      failures++
      blocks.push(`## ${raw}\nCould not cite: ${errorText(error)}`)
    }
  }
  const text = blocks.join('\n\n')
  return failures === args.ids.length ? fail(text) : { text }
}
