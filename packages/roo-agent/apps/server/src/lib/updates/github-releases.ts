/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Reads the newest published Roo release from the public GitHub REST API,
 * unauthenticated. Every failure is classified (offline, rate-limited, no
 * release, HTTP error, malformed body) so the update status can say *why* it
 * is unknown; nothing here ever turns a failure into "up to date".
 */

import type { ReleaseAssetInfo } from './asset-selection'

/** The owner's repository. Override with ROO_UPDATE_REPO (`owner/name`). */
export const DEFAULT_UPDATE_REPO = 'itsramananshul/Roo'
export const GITHUB_API_BASE = 'https://api.github.com'

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/** Bounds the JSON we accept from the API; a release list is far smaller. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

export function resolveUpdateRepo(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.ROO_UPDATE_REPO?.trim()
  return override && REPO_PATTERN.test(override)
    ? override
    : DEFAULT_UPDATE_REPO
}

export type ReleaseCheckErrorKind =
  | 'offline'
  | 'rate_limited'
  | 'no_release'
  | 'http_error'
  | 'invalid_response'

export class ReleaseCheckError extends Error {
  constructor(
    readonly kind: ReleaseCheckErrorKind,
    message: string,
    /** For rate limits: when GitHub says the quota resets (epoch ms). */
    readonly retryAfter?: number,
  ) {
    super(message)
    this.name = 'ReleaseCheckError'
  }
}

export interface GithubRelease {
  tagName: string
  name: string | null
  body: string | null
  htmlUrl: string | null
  publishedAt: string | null
  assets: ReleaseAssetInfo[]
}

interface RawAsset {
  name?: unknown
  size?: unknown
  browser_download_url?: unknown
  digest?: unknown
}

interface RawRelease {
  tag_name?: unknown
  name?: unknown
  body?: unknown
  html_url?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

const str = (value: unknown): string | null =>
  typeof value === 'string' ? value : null

function toRelease(raw: RawRelease): GithubRelease | null {
  const tagName = str(raw.tag_name)
  if (!tagName) return null
  const assets: ReleaseAssetInfo[] = []
  if (Array.isArray(raw.assets)) {
    for (const item of raw.assets as RawAsset[]) {
      const name = str(item?.name)
      const url = str(item?.browser_download_url)
      const size = item?.size
      if (!name || !url || typeof size !== 'number' || size < 0) continue
      assets.push({ name, url, size, digest: str(item.digest) })
    }
  }
  return {
    tagName,
    name: str(raw.name),
    body: str(raw.body),
    htmlUrl: str(raw.html_url),
    publishedAt: str(raw.published_at),
    assets,
  }
}

function rateLimitReset(response: Response): number | undefined {
  const reset = Number(response.headers.get('x-ratelimit-reset'))
  if (Number.isFinite(reset) && reset > 0) return reset * 1000
  const retryAfter = Number(response.headers.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0)
    return Date.now() + retryAfter * 1000
  return undefined
}

async function getJson(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Roo-Updater',
      },
      signal,
    })
  } catch (error) {
    throw new ReleaseCheckError(
      'offline',
      `Could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const limited =
    response.status === 429 ||
    (response.status === 403 &&
      response.headers.get('x-ratelimit-remaining') === '0')
  if (limited) {
    throw new ReleaseCheckError(
      'rate_limited',
      'GitHub rate limit reached; try again later.',
      rateLimitReset(response),
    )
  }
  if (response.status === 404) {
    throw new ReleaseCheckError('no_release', 'No published release was found.')
  }
  if (!response.ok) {
    throw new ReleaseCheckError(
      'http_error',
      `GitHub answered HTTP ${response.status}.`,
    )
  }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new ReleaseCheckError(
      'invalid_response',
      'GitHub response too large.',
    )
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    throw new ReleaseCheckError(
      'offline',
      `Could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new ReleaseCheckError(
      'invalid_response',
      'GitHub returned an unreadable release.',
    )
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ReleaseCheckError(
      'invalid_response',
      'GitHub returned an unreadable release.',
    )
  }
}

/**
 * Returns the newest published, non-draft, non-prerelease release.
 * `/releases/latest` already applies that rule; the list endpoint is the
 * fallback when it 404s, which GitHub also does for repos whose only
 * releases are marked pre-release.
 */
export async function fetchLatestRelease(options: {
  repo: string
  apiBase?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<GithubRelease> {
  const apiBase = options.apiBase ?? GITHUB_API_BASE
  const fetchImpl = options.fetchImpl ?? fetch
  const root = `${apiBase}/repos/${options.repo}`

  try {
    const latest = toRelease(
      (await getJson(
        `${root}/releases/latest`,
        fetchImpl,
        options.signal,
      )) as RawRelease,
    )
    if (!latest) {
      throw new ReleaseCheckError(
        'invalid_response',
        'GitHub returned a release without a tag.',
      )
    }
    return latest
  } catch (error) {
    if (!(error instanceof ReleaseCheckError) || error.kind !== 'no_release') {
      throw error
    }
  }

  const list = await getJson(
    `${root}/releases?per_page=20`,
    fetchImpl,
    options.signal,
  )
  if (!Array.isArray(list)) {
    throw new ReleaseCheckError(
      'invalid_response',
      'GitHub returned an unreadable release list.',
    )
  }
  for (const raw of list as RawRelease[]) {
    if (raw?.draft === true || raw?.prerelease === true) continue
    const release = toRelease(raw)
    if (release) return release
  }
  throw new ReleaseCheckError('no_release', 'No published release was found.')
}
