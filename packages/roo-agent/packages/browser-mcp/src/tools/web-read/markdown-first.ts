import { decodeText } from '../stall-guard'
import type { Extracted } from './html-extract'

/**
 * Markdown-first reading: before opening a tab and running extraction, ask the
 * site for a Markdown version of the page. Many docs sites and agent-aware
 * sites publish one, and it is always cleaner than anything extracted from
 * HTML. In order:
 *
 *   1. the URL itself with `Accept: text/markdown` (content negotiation);
 *   2. `<url>.md` (`index.md` for a directory URL), the llms.txt convention;
 *   3. the nearest `llms.txt` walking up the path: if it links this page's
 *      Markdown version, read that; otherwise report the index so the agent
 *      knows the site has one.
 *
 * These are plain server-side requests without the user's cookies, so they
 * only ever see public content; anything else falls through to the browser.
 */

export const MARKDOWN_FIRST_LIMITS = {
  /** Per-probe cap: a slow site falls through to the browser path. */
  PROBE_TIMEOUT_MS: 4_000,
  BODY_MAX_CHARS: 2_000_000,
  LLMS_TXT_LEVELS: 4,
  /** Shorter than this is not a page's content. */
  MIN_CHARS: 40,
} as const

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  ok: boolean
  status: number
  url?: string
  headers: { get(name: string): string | null }
  text(): Promise<string>
  arrayBuffer?(): Promise<ArrayBuffer>
}>

export interface MarkdownFirstResult {
  extracted?: Extracted
  sourceUrl?: string
  /** The site's llms.txt, when one was found but did not list this page. */
  llmsTxt?: string
  attempts: string[]
}

const MARKDOWN_TYPES = /^text\/(markdown|x-markdown)\b/i

function looksLikeHtml(text: string): boolean {
  return /^\s*(<!doctype html|<html|<head|<body)/i.test(text)
}

function isMarkdownResponse(contentType: string, text: string): boolean {
  if (looksLikeHtml(text)) return false
  if (MARKDOWN_TYPES.test(contentType)) return true
  // Static hosts often serve .md as text/plain.
  return (
    /^text\/plain\b/i.test(contentType) &&
    /(^|\n)(#{1,6} |\* |- |\d+\. |\[.+\]\(.+\))/.test(text)
  )
}

/** `<url>.md`, or `<dir>/index.md` for a directory URL; null when n/a. */
export function markdownSiblingUrl(url: URL): string | null {
  if (url.search) return null
  if (/\.(md|markdown|txt)$/i.test(url.pathname)) return null
  const path = url.pathname.endsWith('/')
    ? `${url.pathname}index.md`
    : `${url.pathname}.md`
  return `${url.origin}${path}`
}

/** llms.txt candidates from the page's directory up to the site root. */
export function llmsTxtCandidates(url: URL, levels: number): string[] {
  const segments = url.pathname.split('/').filter(Boolean)
  // A page URL's own last segment is the page, not a directory.
  if (!url.pathname.endsWith('/')) segments.pop()
  const out: string[] = []
  for (
    let depth = segments.length;
    depth >= 0 && out.length < levels;
    depth--
  ) {
    const dir = segments.slice(0, depth).join('/')
    out.push(`${url.origin}/${dir ? `${dir}/` : ''}llms.txt`)
  }
  return out
}

/** Whether two URLs name the same page, ignoring fragments and trailing slashes. */
function sameAddress(a: string, b: string): boolean {
  try {
    const first = new URL(a)
    const second = new URL(b)
    const path = (url: URL) => url.pathname.replace(/\/+$/, '') || '/'
    return (
      first.origin === second.origin &&
      path(first) === path(second) &&
      first.search === second.search
    )
  } catch {
    return false
  }
}

function normalize(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    return `${parsed.origin}${parsed.pathname.replace(/\/(index)?(\.md)?$/, '').replace(/\.md$/, '')}${parsed.search}`
  } catch {
    return url
  }
}

/** A link in llms.txt that points at this page's Markdown version. */
export function findLlmsLink(
  llmsTxt: string,
  llmsUrl: string,
  pageUrl: string,
): string | null {
  const target = normalize(pageUrl)
  for (const match of llmsTxt.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    let href: string
    try {
      href = new URL(match[1] as string, llmsUrl).href
    } catch {
      continue
    }
    if (normalize(href) === target) return href
  }
  return null
}

function titleOf(markdown: string): string | undefined {
  return markdown.match(/^#\s+(.+)$/m)?.[1]?.trim()
}

async function probe(
  fetchImpl: FetchLike,
  url: string,
  accept: string,
  outer?: AbortSignal,
): Promise<{
  status: number
  contentType: string
  text: string
  finalUrl?: string
} | null> {
  const signals = [AbortSignal.timeout(MARKDOWN_FIRST_LIMITS.PROBE_TIMEOUT_MS)]
  if (outer) signals.push(outer)
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: accept },
      signal: AbortSignal.any(signals),
    })
    if (!response.ok)
      return { status: response.status, contentType: '', text: '' }
    const contentType = response.headers.get('content-type') ?? ''
    const full = response.arrayBuffer
      ? decodeText(new Uint8Array(await response.arrayBuffer()), contentType)
      : await response.text()
    const text = full.slice(0, MARKDOWN_FIRST_LIMITS.BODY_MAX_CHARS)
    return {
      status: response.status,
      contentType,
      text,
      ...(response.url && { finalUrl: response.url }),
    }
  } catch {
    return null
  }
}

function asExtracted(markdown: string, how: string): Extracted {
  const title = titleOf(markdown)
  return {
    extractor: `markdown:${how}`,
    markdown: markdown.trim(),
    ...(title && { title }),
  }
}

export async function tryMarkdownFirst(
  pageUrl: string,
  options: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<MarkdownFirstResult> {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike)
  const attempts: string[] = []
  let url: URL
  try {
    url = new URL(pageUrl)
  } catch {
    return { attempts }
  }
  if (!/^https?:$/.test(url.protocol)) return { attempts }
  const useful = (text: string) =>
    text.trim().length >= MARKDOWN_FIRST_LIMITS.MIN_CHARS

  const sibling = markdownSiblingUrl(url)
  const [negotiated, siblingResult] = await Promise.all([
    probe(
      fetchImpl,
      url.href,
      'text/markdown, text/x-markdown;q=0.9, text/html;q=0.1',
      options.signal,
    ),
    sibling
      ? probe(
          fetchImpl,
          sibling,
          'text/markdown, text/plain;q=0.9',
          options.signal,
        )
      : Promise.resolve(null),
  ])
  const stayedOnPage = (
    requested: string,
    result: { finalUrl?: string } | null,
  ) => !result?.finalUrl || sameAddress(requested, result.finalUrl)
  if (
    negotiated &&
    stayedOnPage(url.href, negotiated) &&
    MARKDOWN_TYPES.test(negotiated.contentType) &&
    useful(negotiated.text) &&
    !looksLikeHtml(negotiated.text)
  ) {
    return {
      extracted: asExtracted(negotiated.text, 'accept'),
      sourceUrl: url.href,
      attempts: ['markdown: served for Accept: text/markdown'],
    }
  }
  attempts.push('markdown: no text/markdown variant')
  if (
    sibling &&
    siblingResult &&
    stayedOnPage(sibling, siblingResult) &&
    isMarkdownResponse(siblingResult.contentType, siblingResult.text) &&
    useful(siblingResult.text)
  ) {
    return {
      extracted: asExtracted(siblingResult.text, 'sibling'),
      sourceUrl: sibling,
      attempts: [...attempts, `markdown: read ${sibling}`],
    }
  }
  if (sibling) attempts.push(`markdown: no ${new URL(sibling).pathname}`)

  const candidates = llmsTxtCandidates(
    url,
    MARKDOWN_FIRST_LIMITS.LLMS_TXT_LEVELS,
  )
  const indexes = await Promise.all(
    candidates.map((candidate) =>
      probe(fetchImpl, candidate, 'text/plain, text/markdown', options.signal),
    ),
  )
  const nearest = candidates.findIndex((_, i) => {
    const found = indexes[i]
    return (
      found && found.text && !looksLikeHtml(found.text) && useful(found.text)
    )
  })
  if (nearest < 0) {
    attempts.push('llms.txt: none')
    return { attempts }
  }
  const llmsUrl = candidates[nearest] as string
  const llms = indexes[nearest] as { text: string }
  const link = findLlmsLink(llms.text, llmsUrl, url.href)
  if (link && link !== sibling) {
    const linked = await probe(
      fetchImpl,
      link,
      'text/markdown, text/plain;q=0.9',
      options.signal,
    )
    if (
      linked &&
      stayedOnPage(link, linked) &&
      isMarkdownResponse(linked.contentType || 'text/markdown', linked.text) &&
      useful(linked.text)
    ) {
      return {
        extracted: asExtracted(linked.text, 'llms.txt'),
        sourceUrl: link,
        llmsTxt: llmsUrl,
        attempts: [...attempts, `llms.txt: ${llmsUrl} links ${link}`],
      }
    }
  }
  attempts.push(`llms.txt: ${llmsUrl} (does not list this page)`)
  return { llmsTxt: llmsUrl, attempts }
}
