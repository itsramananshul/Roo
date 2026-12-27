import { buildContentMarkdownExpression } from '@roo/browser-core/content-markdown'
import type { NavigateResult } from '@roo/cdp-protocol/domains/page'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { type ConsentResult, dismissConsent } from '../consent/dismiss'
import {
  abortable,
  abortableDelay,
  type ToolContext,
  throwIfAborted,
} from '../framework'
import { answerDialogsOnOwnTab } from '../page-ui-notes'
import { guardedFetch, readText } from '../stall-guard'
import { watchTabDownloads } from '../tab-downloads'
import { planRead, type ReadMode, type StrategyId } from './extractor-registry'
import { feedToMarkdown, looksLikeFeed, parseFeed } from './feeds'
import { parseGithubUrl, readGithub } from './github'
import {
  type Extracted,
  extractWithDefuddle,
  extractWithReadability,
  MIN_USEFUL_CHARS,
} from './html-extract'
import { tryMarkdownFirst } from './markdown-first'
import {
  evaluateValue,
  getPageHtml,
  PAGE_ACCESS_LIMITS,
  pageFetch,
  type SettleState,
  waitForSettle,
} from './page-access'
import { redditJsonUrl, redditThreadToMarkdown } from './reddit'
import {
  classifyWalls,
  type PageSignals,
  pageSignalsExpression,
  type WallReport,
} from './walls'
import {
  type YoutubeProbe,
  youtubeProbeExpression,
  youtubeToMarkdown,
} from './youtube'

/** Detection attempts (~500ms apart) for the pre-read consent pass. */
const READ_CONSENT_RETRIES = 3
const POST_CONSENT_SETTLE_MS = 600
/** Strategies whose output is authoritative even when short. */
const STRUCTURED: ReadonlySet<StrategyId> = new Set([
  'github-api',
  'reddit-json',
  'youtube-transcript',
  'feed',
])

export interface WebReadOptions {
  url?: string
  page?: number
  mode: ReadMode
  keepOpen: boolean
  dismissConsent: boolean
}

export type WebReadStatus =
  | 'ok'
  | 'login_required'
  | 'captcha'
  | 'empty'
  | 'unsupported'
  | 'unreachable'

export interface WebReadOutcome {
  status: WebReadStatus
  sourceUrl: string
  extracted?: Extracted
  attempts: string[]
  walls?: WallReport
  consent?: ConsentResult
  /** Page id the content came from, when it is (still) open. */
  page?: number
  openedTab: boolean
  keptOpen: boolean
  note?: string
}

function isFeedSignals(signals: PageSignals): boolean {
  const root = signals.rootName.toLowerCase()
  if (['rss', 'feed', 'rdf:rdf'].includes(root)) return true
  if (/feed\+json|rss\+xml|atom\+xml/i.test(signals.contentType)) return true
  // Chromium shows many feeds as plain text inside a <pre>.
  return (
    /^(text\/plain|text\/xml|application\/xml|application\/json)/i.test(
      signals.contentType,
    ) && looksLikeFeed(signals.textSample)
  )
}

async function readFeedFromPage(
  session: ProtocolApi,
  signals: PageSignals,
): Promise<{ extracted: Extracted | null; note?: string }> {
  if (isFeedSignals(signals)) {
    const body = await evaluateValue<string>(
      session,
      `(document.documentElement && document.documentElement.nodeName.toLowerCase() !== 'html') ? new XMLSerializer().serializeToString(document).slice(0, ${PAGE_ACCESS_LIMITS.FETCH_MAX_CHARS}) : (document.body ? document.body.innerText : '')`,
    )
    const feed = parseFeed(body)
    return feed
      ? {
          extracted: {
            extractor: `feed:${feed.kind}`,
            title: feed.title,
            markdown: feedToMarkdown(feed),
          },
        }
      : { extracted: null, note: 'feed: could not parse the document' }
  }
  const link = signals.feedLinks[0]
  if (!link)
    return { extracted: null, note: 'feed: page declares no RSS/Atom feed' }
  const fetched = await pageFetch(session, link.href)
  if (!fetched.ok || !looksLikeFeed(fetched.text, fetched.contentType)) {
    return {
      extracted: null,
      note: `feed: declared feed ${link.href} was not readable from the page (${fetched.error ?? `HTTP ${fetched.status}`}); web_read that URL directly`,
    }
  }
  const feed = parseFeed(fetched.text)
  return feed
    ? {
        extracted: {
          extractor: `feed:${feed.kind}`,
          title: feed.title,
          markdown: `Feed: ${link.href}\n\n${feedToMarkdown(feed)}`,
        },
      }
    : { extracted: null, note: `feed: could not parse ${link.href}` }
}

async function runInPageStrategy(
  strategy: StrategyId,
  session: ProtocolApi,
  signals: PageSignals,
  html: () => Promise<string>,
): Promise<{ extracted: Extracted | null; note?: string }> {
  switch (strategy) {
    case 'feed':
      return readFeedFromPage(session, signals)
    case 'reddit-json': {
      const jsonUrl = redditJsonUrl(signals.url)
      if (!jsonUrl) return { extracted: null }
      const fetched = await pageFetch(session, jsonUrl)
      if (!fetched.ok) {
        return {
          extracted: null,
          note: `reddit-json: ${fetched.error ?? `HTTP ${fetched.status}`}`,
        }
      }
      return { extracted: redditThreadToMarkdown(fetched.text) }
    }
    case 'youtube-transcript': {
      const probe = await evaluateValue<YoutubeProbe>(
        session,
        youtubeProbeExpression(),
      )
      const extracted = youtubeToMarkdown(probe)
      if (extracted) return { extracted }
      const tried = probe.attempts
        .map(
          (a) =>
            `${a.label} ${
              a.error ??
              `${a.status !== undefined ? `HTTP ${a.status}, ` : ''}${a.length ?? 0} ${a.label === 'transcript-panel' ? 'segments' : 'chars'}`
            }`,
        )
        .join('; ')
      return {
        extracted: null,
        note: probe.tracks.length
          ? `youtube-transcript: captions listed (${probe.tracks.map((t) => t.lang).join(', ')}) but not retrievable (${tried || 'no attempts'})`
          : 'youtube-transcript: this video has no captions',
      }
    }
    case 'defuddle':
      return { extracted: await extractWithDefuddle(await html(), signals.url) }
    case 'readability':
      return { extracted: extractWithReadability(await html(), signals.url) }
    case 'dom': {
      const markdown = await evaluateValue<string>(
        session,
        buildContentMarkdownExpression({ includeLinks: true }),
      )
      return {
        extracted: markdown?.trim()
          ? {
              extractor: 'dom',
              title: signals.title,
              markdown: markdown.trim(),
            }
          : null,
      }
    }
    default:
      return { extracted: null }
  }
}

async function collectSignals(session: ProtocolApi): Promise<PageSignals> {
  return evaluateValue<PageSignals>(session, pageSignalsExpression())
}

/** Server-side first-party API reads (currently the public GitHub API). */
async function runServerSide(
  strategies: StrategyId[],
  url: string,
  attempts: string[],
): Promise<Extracted | null> {
  for (const strategy of strategies) {
    if (strategy !== 'github-api') continue
    const target = parseGithubUrl(url)
    if (!target) continue
    try {
      const { extracted, status } = await readGithub(target)
      if (extracted) return extracted
      attempts.push(`github-api: HTTP ${status}`)
    } catch (error) {
      attempts.push(
        `github-api: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return null
}

/** Fetches a feed URL directly when the browser treats it as a download. */
async function fetchFeedDirect(url: string): Promise<Extracted | null> {
  const { response, watch } = await guardedFetch(url, {
    headers: {
      Accept:
        'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, */*;q=0.5',
    },
  })
  let text: string
  try {
    text = (await readText(response, watch)).slice(
      0,
      PAGE_ACCESS_LIMITS.FETCH_MAX_CHARS,
    )
  } finally {
    watch.dispose()
  }
  if (
    !response.ok ||
    !looksLikeFeed(text, response.headers.get('content-type') ?? '')
  ) {
    return null
  }
  const feed = parseFeed(text)
  return feed
    ? {
        extractor: `feed:${feed.kind}`,
        title: feed.title,
        markdown: feedToMarkdown(feed),
      }
    : null
}

/**
 * Page.navigate answers only once the server replies or the browser fails the
 * load; a server that never replies would hold the call forever. Returns
 * undefined when the time limit passes first.
 */
async function navigateWithinLimit(
  session: ProtocolApi,
  url: string,
  signal?: AbortSignal,
  limitMs = PAGE_ACCESS_LIMITS.LOAD_RETURN_MS,
): Promise<NavigateResult | undefined> {
  throwIfAborted(signal)
  const navigation = session.Page.navigate({ url })
  void navigation.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await abortable(
      Promise.race([
        navigation.then((result) => ({ result })),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), limitMs)
        }),
      ]),
      signal,
    )
    return outcome === 'timeout' ? undefined : outcome.result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function runWebRead(
  ctx: ToolContext,
  options: WebReadOptions,
): Promise<WebReadOutcome> {
  const attempts: string[] = []
  const requestedUrl =
    options.url ??
    (options.page !== undefined
      ? (await ctx.session.pages.refresh(options.page))?.url
      : undefined) ??
    ''

  const initialPlan = planRead(requestedUrl, options.mode)
  if (initialPlan.serverSide.length && !options.keepOpen) {
    const extracted = await runServerSide(
      initialPlan.serverSide,
      requestedUrl,
      attempts,
    )
    if (extracted) {
      return {
        status: 'ok',
        sourceUrl: requestedUrl,
        extracted,
        attempts,
        openedTab: false,
        keptOpen: false,
        ...(options.page !== undefined && { page: options.page }),
      }
    }
  }

  // Markdown the site publishes beats anything extracted from HTML, and it
  // needs no tab. Only for plain article reads of a URL: structured readers
  // (GitHub, Reddit, feeds) and keepOpen callers want the browser path.
  if (
    options.url &&
    !options.keepOpen &&
    (options.mode === 'auto' || options.mode === 'article') &&
    initialPlan.serverSide.length === 0
  ) {
    const markdown = await tryMarkdownFirst(options.url, {
      signal: ctx.signal,
    })
    if (markdown.extracted && markdown.sourceUrl) {
      return {
        status: 'ok',
        sourceUrl: markdown.sourceUrl,
        extracted: markdown.extracted,
        attempts: [...attempts, ...markdown.attempts.slice(-1)],
        openedTab: false,
        keptOpen: false,
      }
    }
    if (markdown.llmsTxt) {
      attempts.push(`site index for agents: ${markdown.llmsTxt}`)
    }
  }

  let pageId = options.page
  let openedTab = false
  let keep = options.keepOpen
  let releaseDialogs = () => {}
  let stopWatchingDownloads: (immediate?: boolean) => Promise<void> =
    async () => {}
  if (options.url) {
    pageId = await ctx.session.pages.newPage('about:blank', {
      background: true,
      windowId: ctx.defaultWindowId,
      tabGroupId: ctx.defaultTabGroupId,
    })
    openedTab = true
    // Nobody sees this background tab while it is read: a dialog in it would
    // freeze the read with nobody to answer it.
    releaseDialogs = answerDialogsOnOwnTab(ctx.session, pageId)
  }
  if (pageId === undefined) throw new Error('web_read needs a url or a page.')
  const resolvedPage: number = pageId
  /** Only report a page id the caller can still use. */
  const pageRef = () => (openedTab && !keep ? {} : { page: resolvedPage })

  try {
    const { session } = await ctx.session.pages.getSession(pageId)
    if (options.url) {
      stopWatchingDownloads = await watchTabDownloads(ctx.session, pageId)
      const navigation = await navigateWithinLimit(
        session,
        options.url,
        ctx.signal,
      )
      if (!navigation) {
        const seconds = Math.round(PAGE_ACCESS_LIMITS.LOAD_RETURN_MS / 1000)
        attempts.push(`navigation: the server did not answer in ${seconds} s`)
        return {
          status: 'unreachable',
          sourceUrl: options.url,
          attempts,
          openedTab,
          keptOpen: keep,
          ...pageRef(),
          note: `The server has not answered after ${seconds} s; it accepted the request but has not replied, so the page could not be read.`,
        }
      }
      if (navigation.isDownload || navigation.errorText) {
        const direct =
          navigation.isDownload ||
          /ERR_ABORTED/.test(navigation.errorText ?? '')
            ? await fetchFeedDirect(options.url).catch(() => null)
            : null
        if (direct) {
          attempts.push(
            'browser treated the URL as a download; fetched the feed directly',
          )
          return {
            status: 'ok',
            sourceUrl: options.url,
            extracted: direct,
            attempts,
            openedTab,
            keptOpen: false,
          }
        }
        const httpFailure = /ERR_HTTP_RESPONSE_CODE_FAILURE/.test(
          navigation.errorText ?? '',
        )
        return {
          status: navigation.isDownload ? 'unsupported' : 'unreachable',
          sourceUrl: options.url,
          attempts,
          openedTab,
          keptOpen: false,
          note: navigation.isDownload
            ? 'The URL is a file download, not a page. Use the download/document tools.'
            : `Navigation failed: ${navigation.errorText}${
                httpFailure
                  ? ' (the site answered with an HTTP error and no page; it may refuse this browser session or require sign-in)'
                  : ''
              }`,
        }
      }
      noteStillLoading(
        attempts,
        options.url,
        await waitForSettle(session, ctx.signal),
      )
    }
    throwIfAborted(ctx.signal)

    let signals = await collectSignals(session)
    if (/application\/pdf/i.test(signals.contentType)) {
      return {
        status: 'unsupported',
        sourceUrl: signals.url,
        attempts,
        openedTab,
        keptOpen: keep,
        ...pageRef(),
        note: `This is a PDF. Read it with pdf_read${pageId === undefined || (openedTab && !keep) ? ` url="${signals.url}"` : ` page=${pageId}`}.`,
      }
    }

    const isFeed = isFeedSignals(signals)
    let consent: ConsentResult | undefined
    if (options.dismissConsent && !isFeed && /^https?:/i.test(signals.url)) {
      consent = await dismissConsent(session, {
        detectRetries: READ_CONSENT_RETRIES,
        signal: ctx.signal,
      })
      if (consent.status === 'dismissed' || consent.status === 'hidden') {
        await abortableDelay(POST_CONSENT_SETTLE_MS, ctx.signal)
        signals = await collectSignals(session)
      }
    }

    const walls = classifyWalls(signals)
    if (walls.blocked) {
      // Leave a tab we opened for the user to solve or sign in.
      keep = true
      return {
        status: walls.blocked === 'captcha' ? 'captcha' : 'login_required',
        sourceUrl: signals.url,
        attempts,
        walls,
        ...(consent && { consent }),
        openedTab,
        keptOpen: openedTab,
        page: pageId,
      }
    }

    const plan = planRead(signals.url, options.mode, isFeed)
    if (signals.url !== requestedUrl && plan.serverSide.length) {
      const extracted = await runServerSide(
        plan.serverSide,
        signals.url,
        attempts,
      )
      if (extracted) {
        return {
          status: 'ok',
          sourceUrl: signals.url,
          extracted,
          attempts,
          walls,
          ...(consent && { consent }),
          openedTab,
          keptOpen: keep,
          ...pageRef(),
        }
      }
    }

    let htmlCache: Promise<string> | null = null
    const html = () => {
      htmlCache ??= getPageHtml(session)
      return htmlCache
    }
    let best: Extracted | null = null
    for (const strategy of plan.inPage) {
      throwIfAborted(ctx.signal)
      let result: { extracted: Extracted | null; note?: string }
      try {
        result = await runInPageStrategy(strategy, session, signals, html)
      } catch (error) {
        if (ctx.signal?.aborted) throw error
        attempts.push(
          `${strategy}: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      if (result.note) attempts.push(result.note)
      const extracted = result.extracted
      if (!extracted) {
        if (!result.note) attempts.push(`${strategy}: no content`)
        continue
      }
      if (
        STRUCTURED.has(strategy) ||
        extracted.markdown.length >= MIN_USEFUL_CHARS
      ) {
        best = extracted
        break
      }
      attempts.push(`${strategy}: only ${extracted.markdown.length} chars`)
      if (!best || extracted.markdown.length > best.markdown.length) {
        best = extracted
      }
    }

    return {
      status: best ? 'ok' : 'empty',
      sourceUrl: signals.url,
      ...(best && { extracted: best }),
      attempts,
      walls,
      ...(consent && { consent }),
      openedTab,
      keptOpen: keep,
      ...pageRef(),
    }
  } finally {
    const stopping = stopWatchingDownloads(Boolean(ctx.signal?.aborted))
    releaseDialogs()
    if (openedTab && !keep) {
      await ctx.session.pages.close(pageId).catch(() => {})
    }
    await stopping
  }
}

/** Says so when the read went ahead before the page finished loading. */
function noteStillLoading(
  attempts: string[],
  url: string,
  settled: SettleState,
): void {
  if (settled.complete) return
  attempts.push(
    `page still loading (${url}, readyState=${settled.readyState}); read what had loaded so far while the browser keeps loading`,
  )
}
