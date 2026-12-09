import { DOMParser } from 'linkedom'
import { htmlToMarkdown } from './html-extract'

const FEED_LIMITS = { ITEMS: 100, SUMMARY_CHARS: 600 } as const

export interface FeedItem {
  title: string
  link?: string
  published?: string
  author?: string
  summary?: string
}

export interface ParsedFeed {
  kind: 'rss' | 'atom' | 'rdf' | 'json'
  title: string
  link?: string
  description?: string
  items: FeedItem[]
  totalItems: number
}

type XmlElement = {
  tagName: string
  textContent: string | null
  children: ArrayLike<XmlElement>
  getAttribute(name: string): string | null
}

function localName(element: XmlElement): string {
  return element.tagName.toLowerCase()
}

function children(element: XmlElement, ...names: string[]): XmlElement[] {
  return Array.from(element.children).filter((child) =>
    names.includes(localName(child)),
  )
}

function text(element: XmlElement | undefined): string | undefined {
  const value = element?.textContent?.trim()
  return value ? value : undefined
}

function firstText(element: XmlElement, ...names: string[]) {
  for (const name of names) {
    const value = text(children(element, name)[0])
    if (value) return value
  }
  return undefined
}

function summarize(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const markdown = /<[a-z][\s\S]*>/i.test(raw) ? htmlToMarkdown(raw) : raw
  const flat = markdown.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > FEED_LIMITS.SUMMARY_CHARS
    ? `${flat.slice(0, FEED_LIMITS.SUMMARY_CHARS)}…`
    : flat
}

function atomLink(element: XmlElement): string | undefined {
  const links = children(element, 'link')
  const preferred =
    links.find((link) => {
      const rel = link.getAttribute('rel')
      return !rel || rel === 'alternate'
    }) ?? links[0]
  return preferred?.getAttribute('href') ?? undefined
}

/** True when the text looks like an RSS/Atom/RDF or JSON Feed document. */
export function looksLikeFeed(body: string, contentType = ''): boolean {
  if (/(rss|atom)\+xml|feed\+json/i.test(contentType)) return true
  const head = body.slice(0, 2_000)
  if (
    /^\s*\{/.test(head) &&
    /"version"\s*:\s*"https:\/\/jsonfeed\.org/.test(head)
  )
    return true
  return /<(rss|feed|rdf:RDF)[\s>]/i.test(head)
}

export function parseFeed(body: string): ParsedFeed | null {
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) return parseJsonFeed(trimmed)
  const doc = new DOMParser().parseFromString(
    trimmed,
    'text/xml',
  ) as unknown as {
    documentElement: XmlElement | null
  }
  const root = doc.documentElement
  if (!root) return null
  const rootName = localName(root)

  if (rootName === 'rss' || rootName === 'rdf:rdf') {
    const channel = children(root, 'channel')[0] ?? root
    const itemParent = rootName === 'rdf:rdf' ? root : channel
    const all = children(itemParent, 'item')
    return {
      kind: rootName === 'rss' ? 'rss' : 'rdf',
      title: firstText(channel, 'title') ?? '(untitled feed)',
      link: firstText(channel, 'link'),
      description: summarize(firstText(channel, 'description')),
      totalItems: all.length,
      items: all.slice(0, FEED_LIMITS.ITEMS).map((item) => ({
        title: firstText(item, 'title') ?? '(untitled)',
        link: firstText(item, 'link') ?? firstText(item, 'guid'),
        published: firstText(item, 'pubdate', 'dc:date'),
        author: firstText(item, 'dc:creator', 'author'),
        summary: summarize(
          firstText(item, 'description') ?? firstText(item, 'content:encoded'),
        ),
      })),
    }
  }

  if (rootName === 'feed') {
    const all = children(root, 'entry')
    return {
      kind: 'atom',
      title: firstText(root, 'title') ?? '(untitled feed)',
      link: atomLink(root),
      description: summarize(firstText(root, 'subtitle')),
      totalItems: all.length,
      items: all.slice(0, FEED_LIMITS.ITEMS).map((entry) => {
        const author = children(entry, 'author')[0]
        return {
          title: firstText(entry, 'title') ?? '(untitled)',
          link: atomLink(entry),
          published: firstText(entry, 'published', 'updated'),
          author: author ? firstText(author, 'name') : undefined,
          summary: summarize(firstText(entry, 'summary', 'content')),
        }
      }),
    }
  }
  return null
}

function parseJsonFeed(body: string): ParsedFeed | null {
  let data: {
    title?: string
    home_page_url?: string
    description?: string
    items?: {
      title?: string
      url?: string
      date_published?: string
      authors?: { name?: string }[]
      summary?: string
      content_text?: string
      content_html?: string
    }[]
  }
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (!Array.isArray(data.items)) return null
  return {
    kind: 'json',
    title: data.title ?? '(untitled feed)',
    link: data.home_page_url,
    description: data.description,
    totalItems: data.items.length,
    items: data.items.slice(0, FEED_LIMITS.ITEMS).map((item) => ({
      title: item.title ?? '(untitled)',
      link: item.url,
      published: item.date_published,
      author: item.authors?.[0]?.name,
      summary: summarize(
        item.summary ?? item.content_text ?? item.content_html,
      ),
    })),
  }
}

export function feedToMarkdown(feed: ParsedFeed): string {
  const lines = [`# ${feed.title}`]
  if (feed.link) lines.push(`Site: ${feed.link}`)
  if (feed.description) lines.push('', feed.description)
  lines.push(
    '',
    `${feed.kind.toUpperCase()} feed, ${feed.totalItems} item(s)${
      feed.totalItems > feed.items.length
        ? ` (first ${feed.items.length} shown)`
        : ''
    }:`,
    '',
  )
  feed.items.forEach((item, index) => {
    const title = item.link ? `[${item.title}](${item.link})` : item.title
    const meta = [item.published, item.author].filter(Boolean).join(' · ')
    lines.push(`${index + 1}. ${title}${meta ? ` (${meta})` : ''}`)
    if (item.summary) lines.push(`   ${item.summary}`)
  })
  return lines.join('\n')
}
