import { Readability } from '@mozilla/readability'
import { Defuddle } from 'defuddle/node'
import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'

export interface Extracted {
  extractor: string
  markdown: string
  title?: string
  author?: string
  published?: string
  site?: string
  description?: string
}

/**
 * Inline `data:` URIs (base64 images, tracking pixels) can be hundreds of KB
 * and carry no readable content. Keep the alt text only.
 */
function dropDataUris(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\(\s*data:[^)]*\)/gi, (_m, alt: string) =>
      alt.trim() ? `[image: ${alt.trim()}]` : '',
    )
    .replace(/\]\(\s*data:[^)]*\)/gi, ']')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Defuddle (MIT) on the serialized live DOM, run in-process with linkedom.
 * `useAsync: false` keeps Defuddle from calling third-party APIs (for
 * example fxtwitter) when the local HTML is thin.
 */
export async function extractWithDefuddle(
  html: string,
  url: string,
): Promise<Extracted | null> {
  const { document } = parseHTML(html)
  const result = await Defuddle(document as unknown as Document, url, {
    markdown: true,
    useAsync: false,
  })
  const markdown = dropDataUris(result.content ?? '')
  if (!markdown) return null
  return {
    extractor: result.extractorType
      ? `defuddle:${result.extractorType}`
      : 'defuddle',
    markdown,
    ...(result.title && { title: result.title }),
    ...(result.author && { author: result.author }),
    ...(result.published && { published: result.published }),
    ...(result.site && { site: result.site }),
    ...(result.description && { description: result.description }),
  }
}

let turndown: TurndownService | null = null

export function htmlToMarkdown(html: string): string {
  turndown ??= new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  })
  const { document } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  )
  return turndown
    .turndown(document.body as unknown as HTMLElement)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Mozilla Readability (Apache-2.0) as the second main-content extractor. */
export function extractWithReadability(
  html: string,
  url: string,
): Extracted | null {
  const { document } = parseHTML(html)
  try {
    // Readability resolves relative links against documentURI/baseURI.
    Object.defineProperty(document, 'documentURI', { value: url })
    Object.defineProperty(document, 'baseURI', { value: url })
  } catch {}
  const article = new Readability(document as unknown as Document, {
    charThreshold: 200,
  }).parse()
  if (!article?.content) return null
  const markdown = dropDataUris(htmlToMarkdown(article.content))
  if (!markdown) return null
  return {
    extractor: 'readability',
    markdown,
    ...(article.title && { title: article.title }),
    ...(article.byline && { author: article.byline }),
    ...(article.siteName && { site: article.siteName }),
    ...(article.publishedTime && { published: article.publishedTime }),
    ...(article.excerpt && { description: article.excerpt }),
  }
}
