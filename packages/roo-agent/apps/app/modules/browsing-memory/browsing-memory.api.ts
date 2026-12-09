import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'

/**
 * REST client for browsing memory (apps/server/src/api/routes/
 * browsing-memory.ts): the opt-in local index of pages the user visited.
 * Times are epoch milliseconds.
 */

export interface BrowsingMemorySettings {
  enabled: boolean
  retentionDays: number
  excludedDomains: string[]
  pausedHosts: string[]
  pageCount: number
  /** The shipped list, for "reset to defaults". */
  defaultExcludedDomains: string[]
}

export interface BrowsingMemorySettingsPatch {
  enabled?: boolean
  retentionDays?: number
  excludedDomains?: string[]
  pausedHosts?: string[]
}

export interface BrowsingPageHit {
  id: string
  url: string
  host: string
  title: string
  snippet: string
  highlights: Array<[number, number]>
  visitedAt: number
  visitCount: number
}

export async function browsingMemoryRequest<T>(
  path: string,
  init?: RequestInit,
  baseUrl?: string,
): Promise<T> {
  const base = baseUrl ?? (await resolveAgentServerUrl())
  const response = await fetch(`${base}/browsing-memory${path}`, {
    cache: 'no-store',
    ...init,
    headers: init?.body
      ? { 'content-type': 'application/json', ...init.headers }
      : init?.headers,
  })
  if (!response.ok) {
    let message = `Browsing memory request failed (${response.status})`
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body.error === 'string') message = body.error
    } catch {}
    throw new Error(message)
  }
  return (await response.json()) as T
}

export function getBrowsingMemorySettings(): Promise<BrowsingMemorySettings> {
  return browsingMemoryRequest('/settings')
}

export function updateBrowsingMemorySettings(
  patch: BrowsingMemorySettingsPatch,
): Promise<BrowsingMemorySettings> {
  return browsingMemoryRequest('/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export function setBrowsingMemorySitePaused(
  host: string,
  paused: boolean,
): Promise<BrowsingMemorySettings> {
  return browsingMemoryRequest('/pause', {
    method: 'POST',
    body: JSON.stringify({ host, paused }),
  })
}

export async function deleteAllBrowsingMemory(): Promise<number> {
  const { deleted } = await browsingMemoryRequest<{ deleted: number }>(
    '/pages',
    { method: 'DELETE' },
  )
  return deleted
}

/** How many learned site steps (site recipes) are kept. */
export async function getSiteRecipeCount(): Promise<number> {
  const { count } = await browsingMemoryRequest<{ count: number }>(
    '/site-recipes',
  )
  return count
}

/** Forgets every learned site step; returns how many there were. */
export async function forgetSiteRecipes(): Promise<number> {
  const { deleted } = await browsingMemoryRequest<{ deleted: number }>(
    '/site-recipes',
    { method: 'DELETE' },
  )
  return deleted
}
