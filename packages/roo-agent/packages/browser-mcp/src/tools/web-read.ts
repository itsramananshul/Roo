import { z } from 'zod/v4'
import { wasUserAsked } from './challenge-handoff'
import { describeConsent } from './consent/dismiss'
import { defineTool, errorResult, textResult } from './framework'
import { writeTempToolOutputFile } from './output-file'
import { wrapUntrusted } from './trust-boundary'
import { READ_MODES } from './web-read/extractor-registry'
import type { Extracted } from './web-read/html-extract'
import { runWebRead, type WebReadOutcome } from './web-read/read-page'

export const WEB_READ_LIMITS = {
  DEFAULT_INLINE_CHARS: 8_000,
  MAX_INLINE_CHARS: 100_000,
} as const

function documentBody(extracted: Extracted): string {
  const meta = [
    extracted.author && `By ${extracted.author}`,
    extracted.published,
    extracted.site,
  ]
    .filter(Boolean)
    .join(' · ')
  const startsWithTitle =
    extracted.title &&
    extracted.markdown.trimStart().startsWith(`# ${extracted.title}`)
  // Structured extractors write their own heading and byline.
  if (startsWithTitle) return extracted.markdown
  return [
    extracted.title ? `# ${extracted.title}` : '',
    meta,
    extracted.markdown,
  ]
    .filter(Boolean)
    .join('\n\n')
}

function accessLine(outcome: WebReadOutcome): string {
  const parts: string[] = []
  if (outcome.walls?.paywalled) parts.push('paywalled (content may be partial)')
  if (outcome.walls?.loggedOut) parts.push('looks logged out')
  if (outcome.consent && outcome.consent.status !== 'none') {
    parts.push(describeConsent(outcome.consent))
  }
  return parts.length ? parts.join('; ') : 'ok'
}

export const web_read = defineTool({
  name: 'web_read',
  description:
    "Read a web page as clean Markdown. Give `url` to open it in a background tab of the user's signed-in browser (closed afterwards unless keepOpen), or `page` for an open page. Picks the best source automatically: site APIs/feeds (GitHub, Reddit threads, YouTube transcripts, RSS/Atom), then main-content extraction, then the raw DOM. Dismisses cookie banners (reject) first. mode: article, thread (post + comments), transcript, feed, raw. Reports login walls and CAPTCHAs instead of guessing: on `captcha` or `login_required`, hand the left-open tab to the user. Prefer this over `read` for reading.",
  input: z
    .object({
      url: z
        .string()
        .url()
        .optional()
        .describe('http(s) URL to read in a background tab.'),
      page: z
        .number()
        .int()
        .optional()
        .describe('Page id from `tabs`, to read an open page instead.'),
      mode: z.enum(READ_MODES).default('auto'),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(WEB_READ_LIMITS.MAX_INLINE_CHARS)
        .default(WEB_READ_LIMITS.DEFAULT_INLINE_CHARS)
        .describe('Inline character budget; the full text spills to a file.'),
      keepOpen: z
        .boolean()
        .default(false)
        .describe('Keep the tab opened for `url` and return its page id.'),
      dismissConsent: z.boolean().default(true),
    })
    .strict(),
  annotations: {
    title: 'Read web page',
    readOnlyHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    if ((args.url === undefined) === (args.page === undefined)) {
      return errorResult('web_read: give exactly one of url or page.')
    }
    if (args.url && !/^https?:\/\//i.test(args.url)) {
      return errorResult('web_read: only http(s) URLs can be read.')
    }

    const outcome = await runWebRead(ctx, {
      url: args.url,
      page: args.page,
      mode: args.mode,
      keepOpen: args.keepOpen,
      dismissConsent: args.dismissConsent,
    })

    const header = [
      `Source: ${outcome.sourceUrl}`,
      `Status: ${outcome.status}`,
      outcome.extracted ? `Extractor: ${outcome.extracted.extractor}` : '',
      `Access: ${accessLine(outcome)}`,
      outcome.attempts.length
        ? `Fallbacks: ${outcome.attempts.join(' | ')}`
        : '',
      outcome.page !== undefined && outcome.openedTab
        ? `Tab left open as page ${outcome.page}.`
        : '',
    ].filter(Boolean)

    const structured = {
      url: outcome.sourceUrl,
      status: outcome.status,
      extractor: outcome.extracted?.extractor ?? null,
      title: outcome.extracted?.title ?? null,
      page: outcome.page ?? null,
      paywalled: outcome.walls?.paywalled ?? false,
      loggedOut: outcome.walls?.loggedOut ?? false,
      consent: outcome.consent?.status ?? null,
    }

    if (outcome.walls?.blocked) {
      header.push(`Detected: ${outcome.walls.matched.join(', ')}`)
    }
    const wasAsked = [outcome.sourceUrl, args.url].some(
      (url) => url && wasUserAsked(ctx.session, ctx.caller?.id, url),
    )
    if (outcome.status === 'captcha') {
      header.push(
        wasAsked
          ? 'captcha: a bot check blocks this page. The user was already asked about this site in this run, so do not ask again: use another source or report it.'
          : 'captcha: hand off to the user. A bot check blocks this page; ask the user to solve it in the open tab, then read it again with `page`.',
      )
      return textResult(header.join('\n'), { ...structured, contentLength: 0 })
    }
    if (outcome.status === 'login_required') {
      header.push(
        wasAsked
          ? 'login required: the site asks to sign in. The user was already asked about this site in this run, so do not ask again: read the tab they used with `page`, use another source or report it.'
          : 'login required: the site asks to sign in. Ask the user to sign in in the open tab (never enter credentials yourself), then read again.',
      )
      return textResult(header.join('\n'), { ...structured, contentLength: 0 })
    }
    if (!outcome.extracted) {
      if (outcome.note) header.push(outcome.note)
      else header.push('No readable content was found on this page.')
      return textResult(header.join('\n'), { ...structured, contentLength: 0 })
    }

    const body = documentBody(outcome.extracted)
    if (body.length <= args.maxChars) {
      header.push(`Length: ${body.length} chars`)
      return textResult(
        `${header.join('\n')}\n\n${wrapUntrusted(body, outcome.sourceUrl)}`,
        { ...structured, contentLength: body.length, truncated: false },
      )
    }
    const path = await writeTempToolOutputFile({
      toolName: 'web_read',
      extension: 'md',
      content: wrapUntrusted(body, outcome.sourceUrl),
    })
    header.push(
      `Length: ${body.length} chars; truncated to ${args.maxChars}. Full text saved to: ${path}`,
    )
    return textResult(
      `${header.join('\n')}\n\n${wrapUntrusted(body.slice(0, args.maxChars), outcome.sourceUrl)}`,
      { ...structured, contentLength: body.length, truncated: true, path },
    )
  },
})
