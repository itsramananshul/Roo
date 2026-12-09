/**
 * Central, data-driven routing for web_read. Site routes say which structured
 * source to try for a URL; mode chains say which extractors run, in order.
 * Adding a site means adding a route row (and, if it needs a new structured
 * source, one strategy in read-page.ts) — never a per-account special case.
 */

export const READ_MODES = [
  'auto',
  'article',
  'thread',
  'transcript',
  'feed',
  'raw',
] as const
export type ReadMode = (typeof READ_MODES)[number]

export type StrategyId =
  | 'github-api'
  | 'reddit-json'
  | 'youtube-transcript'
  | 'feed'
  | 'defuddle'
  | 'readability'
  | 'dom'

interface SiteRoute {
  id: string
  /** Hostnames; a route also matches their subdomains. */
  hosts: readonly string[]
  path?: RegExp
  strategy: StrategyId
  /** Modes in which this structured source is attempted. */
  modes: readonly ReadMode[]
  /**
   * Runs from the server against the site's own public API before (or
   * instead of) opening a tab. Only first-party public endpoints qualify.
   */
  serverSide?: boolean
}

const SITE_ROUTES: readonly SiteRoute[] = [
  {
    id: 'github',
    hosts: ['github.com'],
    path: /^\/[^/]+\/[^/]+(\/(issues|pull)\/\d+(\/files)?)?\/?$/,
    strategy: 'github-api',
    modes: ['auto', 'article', 'thread'],
    serverSide: true,
  },
  {
    id: 'reddit',
    hosts: ['reddit.com'],
    path: /\/comments\/[a-z0-9]+/i,
    strategy: 'reddit-json',
    modes: ['auto', 'thread'],
  },
  {
    id: 'youtube',
    hosts: ['youtube.com'],
    path: /^\/(watch$|shorts\/|live\/)/,
    strategy: 'youtube-transcript',
    modes: ['auto', 'transcript'],
  },
]

/** Generic extractor order per mode, after any matching site route. */
const MODE_CHAINS: Readonly<Record<ReadMode, readonly StrategyId[]>> = {
  auto: ['defuddle', 'readability', 'dom'],
  article: ['defuddle', 'readability', 'dom'],
  thread: ['defuddle', 'dom'],
  transcript: [],
  feed: ['feed'],
  raw: ['dom'],
}

function hostMatches(hostname: string, host: string): boolean {
  const name = hostname.toLowerCase()
  return name === host || name.endsWith(`.${host}`)
}

function matchRoutes(rawUrl: string, mode: ReadMode): SiteRoute[] {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return []
  }
  return SITE_ROUTES.filter(
    (route) =>
      route.modes.includes(mode) &&
      route.hosts.some((host) => hostMatches(url.hostname, host)) &&
      (!route.path || route.path.test(url.pathname)),
  )
}

export interface ReadPlan {
  /** Structured sources that need no tab (tried first for URL reads). */
  serverSide: StrategyId[]
  /** Strategies that run against the loaded page, in order. */
  inPage: StrategyId[]
}

/**
 * Orders strategies for a URL and mode. A page that is itself a feed always
 * reads as a feed first, whatever the mode (except raw).
 */
export function planRead(
  rawUrl: string,
  mode: ReadMode,
  isFeed = false,
): ReadPlan {
  const routes = matchRoutes(rawUrl, mode)
  const serverSide = routes
    .filter((route) => route.serverSide)
    .map((route) => route.strategy)
  const inPage: StrategyId[] = []
  if (isFeed && mode !== 'raw') inPage.push('feed')
  for (const route of routes) {
    if (!route.serverSide) inPage.push(route.strategy)
  }
  for (const strategy of MODE_CHAINS[mode]) {
    if (!inPage.includes(strategy)) inPage.push(strategy)
  }
  return { serverSide, inPage }
}
