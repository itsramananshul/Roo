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

/** Below this, a generic extractor's output is treated as a miss. */
export const MIN_USEFUL_CHARS = 200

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

/** Blocks Defuddle takes for the whole article, though a page can repeat them. */
const POST_SELECTORS = [
  '.post',
  '.post-content',
  '.post-body',
  '.entry-content',
  '.article-content',
  '.article-body',
  '.markdown-body',
  'article',
  '[role="article"]',
]
const LIST_MARK = 'data-roo-post-list'
/** Shorter texts ("Reply", a date) do not tell one post from another. */
const MIN_PROBE_CHARS = 12

const lettersOnly = (text: string) =>
  text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()

/** The longest single text in a post, to recognize the post in Markdown. */
function probeOf(post: Element): string {
  let longest = ''
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const text = lettersOnly(node.textContent ?? '')
      if (text.length > longest.length) longest = text
    } else if (!/^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/i.test(node.nodeName)) {
      for (const child of Array.from(node.childNodes)) walk(child)
    }
  }
  walk(post)
  return longest
}

/**
 * Finds the lists of like posts on a page (a thread's answers, a blog's
 * entries), marks each list's parent with its index and returns the probes of
 * its posts. Posts belong together when they, or the wrappers that hold one
 * post each, are like siblings; an article and its related-article cards
 * elsewhere on the page are not.
 */
function markPostLists(document: Document): string[][] {
  const lists: string[][] = []
  const indexOf = new Map<Element, number>()
  for (const selector of POST_SELECTORS) {
    const posts = new Set(
      Array.from(document.querySelectorAll(selector)).filter(
        (post) => !post.parentElement?.closest(selector),
      ),
    )
    // Every element that holds exactly one post, under its parent.
    const count = new Map<Element, number>()
    for (const post of posts) {
      let holder: Element | null = post
      for (; holder; holder = holder.parentElement)
        count.set(holder, (count.get(holder) ?? 0) + 1)
    }
    const single = new Map<Element, Array<{ item: Element; names: string[] }>>()
    for (const [item, held] of count) {
      if (held !== 1 || !item.parentElement) continue
      const entry = { item, names: Array.from(item.classList) }
      const siblings = single.get(item.parentElement)
      if (siblings) siblings.push(entry)
      else single.set(item.parentElement, [entry])
    }
    const listed = new Set<Element>()
    for (const [parent, siblings] of single) {
      for (const { item, names } of siblings) {
        if (listed.has(item)) continue
        const items = siblings
          .filter(
            (other) =>
              other.item.tagName === item.tagName &&
              posts.has(other.item) === posts.has(item) &&
              (names.length === 0
                ? other.names.length === 0
                : names.some((name) => other.names.includes(name))),
          )
          .map((other) => other.item)
        if (items.length < 2) continue
        for (const other of items) listed.add(other)
        const probes = items
          .map(probeOf)
          .filter((probe) => probe.length >= MIN_PROBE_CHARS)
        const index = indexOf.get(parent)
        if (index !== undefined) lists[index].push(...probes)
        else {
          indexOf.set(parent, lists.length)
          parent.setAttribute(LIST_MARK, String(lists.length))
          lists.push(probes)
        }
      }
    }
  }
  return lists
}

/**
 * Defuddle can take one post of a list for the whole article. When some posts
 * of a list are in its result and others are not, reads the whole list. The
 * list only counts when it also holds everything else in that result: an
 * article that links to a related card or quotes a comment is not a post of
 * that list, and must not be replaced by it.
 */
async function readWholeList(
  html: string,
  url: string,
  lists: readonly string[][],
  markdown: string,
): Promise<string | null> {
  const countIn = (text: string) => {
    const letters = lettersOnly(text)
    return (probes: readonly string[]) =>
      probes.filter((probe) => letters.includes(probe)).length
  }
  const before = countIn(markdown)
  let list = -1
  let missing = 0
  for (const [index, probes] of lists.entries()) {
    const found = before(probes)
    if (found > 0 && probes.length - found > missing) {
      list = index
      missing = probes.length - found
    }
  }
  if (list < 0) return null
  const { document } = parseHTML(html)
  markPostLists(document as unknown as Document)
  const result = await Defuddle(document as unknown as Document, url, {
    markdown: true,
    useAsync: false,
    contentSelector: `[${LIST_MARK}="${list}"]`,
  })
  const whole = dropDataUris(result.content ?? '')
  if (countIn(whole)(lists[list]) <= before(lists[list])) return null
  const letters = lettersOnly(whole)
  const keepsAll = markdown
    .split('\n')
    .map(lettersOnly)
    .every((line) => line.length < MIN_PROBE_CHARS || letters.includes(line))
  return keepsAll ? whole : null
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
  const lists = markPostLists(document as unknown as Document)
  const result = await Defuddle(document as unknown as Document, url, {
    markdown: true,
    useAsync: false,
  })
  let markdown = dropDataUris(result.content ?? '')
  if (!markdown) return null
  // A miss stays short, so that the caller turns to the next extractor: a lone
  // card must not grow into a list that passes for the article.
  if (!result.extractorType && markdown.length >= MIN_USEFUL_CHARS) {
    markdown = (await readWholeList(html, url, lists, markdown)) ?? markdown
  }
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
