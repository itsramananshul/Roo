import type { Extracted } from './html-extract'

const REDDIT_LIMITS = {
  COMMENTS: 400,
  DEPTH: 8,
  BODY_CHARS: 4_000,
} as const

/** The same-origin `.json` view of a Reddit thread URL, or null. */
export function redditJsonUrl(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (!/(^|\.)reddit\.com$/i.test(url.hostname)) return null
  if (!/\/comments\/[a-z0-9]+/i.test(url.pathname)) return null
  const path = url.pathname.replace(/\/+$/, '').replace(/\.json$/i, '')
  return `${url.origin}${path}.json?raw_json=1&limit=500`
}

interface Thing {
  kind: string
  data: Record<string, unknown>
}

interface Listing {
  kind: 'Listing'
  data: { children: Thing[] }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function clip(text: string): string {
  return text.length > REDDIT_LIMITS.BODY_CHARS
    ? `${text.slice(0, REDDIT_LIMITS.BODY_CHARS)}… (truncated)`
    : text
}

function indent(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')
}

function isoTime(seconds: unknown): string {
  const value = num(seconds)
  return value
    ? new Date(value * 1000).toISOString().slice(0, 16).replace('T', ' ')
    : ''
}

/** Comments hidden behind a "more" item; a "continue this thread" link hides at least one. */
function moreHidden(thing: Thing): number {
  const hidden = num(thing.data.count) ?? 0
  if (hidden > 0) return hidden
  return thing.data.id === '_' ? 1 : 0
}

/** Formats a Reddit `.json` thread response; null if it is not one. */
export function redditThreadToMarkdown(body: string): Extracted | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length < 2) return null
  const [postListing, commentListing] = parsed as [Listing, Listing]
  const post = postListing?.data?.children?.[0]?.data
  if (!post) return null

  const lines: string[] = [`# ${str(post.title)}`]
  lines.push(
    [
      str(post.subreddit_name_prefixed),
      `u/${str(post.author) || '[deleted]'}`,
      isoTime(post.created_utc),
      num(post.score) !== undefined ? `${num(post.score)} points` : '',
      num(post.num_comments) !== undefined
        ? `${num(post.num_comments)} comments`
        : '',
    ]
      .filter(Boolean)
      .join(' · '),
  )
  const linkUrl = str(post.url)
  if (!post.is_self && linkUrl) lines.push(`Link: ${linkUrl}`)
  const selftext = str(post.selftext).trim()
  if (selftext) lines.push('', clip(selftext))

  let count = 0
  let omitted = 0
  const walk = (things: Thing[], depth: number) => {
    for (const thing of things) {
      if (thing.kind === 'more') {
        omitted += moreHidden(thing)
        continue
      }
      if (thing.kind !== 't1') continue
      if (count >= REDDIT_LIMITS.COMMENTS || depth > REDDIT_LIMITS.DEPTH) {
        omitted++
        continue
      }
      count++
      const data = thing.data
      const prefix = '  '.repeat(depth)
      const score = num(data.score)
      lines.push(
        `${prefix}- **u/${str(data.author) || '[deleted]'}**${score !== undefined ? ` (${score})` : ''}:`,
        indent(clip(str(data.body).trim()), `${prefix}  `),
      )
      const replies = data.replies as Listing | '' | undefined
      if (replies && typeof replies === 'object') {
        walk(replies.data?.children ?? [], depth + 1)
      }
    }
  }
  lines.push('', '## Comments', '')
  walk(commentListing?.data?.children ?? [], 0)
  if (count === 0) lines.push('(no comments loaded)')
  if (omitted) lines.push('', `… ${omitted} more comments not loaded.`)

  return {
    extractor: 'reddit-json',
    title: str(post.title),
    author: str(post.author),
    markdown: lines.join('\n'),
  }
}
