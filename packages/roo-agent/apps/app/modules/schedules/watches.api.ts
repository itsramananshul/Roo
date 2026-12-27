import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'

/**
 * REST client for the server's page watches (apps/server/src/api/routes/
 * watches.ts). Shapes mirror the server's JSON: times are epoch milliseconds
 * and the stored page text never leaves the server.
 */

export interface PageWatch {
  id: string
  name: string
  url: string
  selector: string | null
  intervalMinutes: number
  enabled: boolean
  notify: boolean
  lastCheckedAt: number | null
  lastChangedAt: number | null
  lastContentHash: string | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface PageWatchCheck {
  id: string
  watchId: string
  checkedAt: number
  /** False for the baseline check and for failures. */
  changed: boolean
  contentHash: string | null
  diff: string | null
  error: string | null
}

/** Per watch, the row number of a check; it goes up with every check added. */
export type PageWatchRows = Record<string, number>

export interface PageWatchChange {
  /** Compare this, not `checkedAt`: the computer clock may have been changed. */
  row: number
  checkId: string
  watchId: string
  name: string
  url: string
  notify: boolean
  checkedAt: number
  diff: string | null
}

export interface NewPageWatch {
  url: string
  name?: string
  selector?: string | null
  intervalMinutes?: number
  enabled?: boolean
  notify?: boolean
}

export interface CheckNowResult {
  watch: PageWatch
  check: PageWatchCheck | null
  changed: boolean
  error: string | null
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const baseUrl = await resolveAgentServerUrl()
  const response = await fetch(`${baseUrl}/watches${path}`, {
    ...init,
    headers: init?.body
      ? { 'content-type': 'application/json', ...init.headers }
      : init?.headers,
  })
  if (!response.ok) {
    let message = `Watch request failed (${response.status})`
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body.error === 'string') message = body.error
    } catch {}
    throw new Error(message)
  }
  return (await response.json()) as T
}

export async function listPageWatches(): Promise<PageWatch[]> {
  return (await request<{ watches: PageWatch[] }>('')).watches
}

export async function createPageWatch(input: NewPageWatch): Promise<PageWatch> {
  const { watch } = await request<{ watch: PageWatch }>('', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return watch
}

export async function updatePageWatch(
  id: string,
  patch: Partial<NewPageWatch>,
): Promise<PageWatch> {
  const { watch } = await request<{ watch: PageWatch }>(
    `/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
  return watch
}

export async function deletePageWatch(id: string): Promise<void> {
  await request(`/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function listPageWatchChecks(
  id: string,
): Promise<PageWatchCheck[]> {
  const { checks } = await request<{ checks: PageWatchCheck[] }>(
    `/${encodeURIComponent(id)}/checks`,
  )
  return checks
}

export async function checkPageWatchNow(id: string): Promise<CheckNowResult> {
  return request<CheckNowResult>(`/${encodeURIComponent(id)}/check-now`, {
    method: 'POST',
  })
}

/**
 * The changes to page watches after the given rows, or after a time, in the
 * order they were found. An answer holds a limited number of them.
 */
export type PageWatchChangesQuery = { after: PageWatchRows } | { since: number }

export interface PageWatchChangesAnswer {
  changes: PageWatchChange[]
  /** The newest check of every watch, whether or not the page had changed. */
  newestRows: PageWatchRows
}

export async function listPageWatchChanges(
  query: PageWatchChangesQuery,
): Promise<PageWatchChangesAnswer> {
  return request('/changes', { method: 'POST', body: JSON.stringify(query) })
}

export type WatchNotificationStatus = 'granted' | 'done' | 'wait'

export interface WatchNotificationRef {
  watchId: string
  checkId: string
}

/** Asks the server whether this profile may show a notification now. */
export async function claimWatchNotifications(
  workerId: string,
  changes: WatchNotificationRef[],
): Promise<Record<string, WatchNotificationStatus>> {
  try {
    const { statuses } = await request<{
      statuses: Record<string, WatchNotificationStatus>
    }>('/notifications/claim', {
      method: 'POST',
      body: JSON.stringify({ workerId, changes }),
    })
    return statuses
  } catch (error) {
    // A server from before notification claims: let this profile announce it.
    if (error instanceof Error && error.message.includes('(404)')) {
      return Object.fromEntries(
        changes.map((change) => [change.checkId, 'granted' as const]),
      )
    }
    throw error
  }
}

/** Confirms that this profile showed the granted notification. */
export async function acknowledgeWatchNotifications(
  workerId: string,
  changes: WatchNotificationRef[],
): Promise<void> {
  try {
    await request('/notifications/ack', {
      method: 'POST',
      body: JSON.stringify({ workerId, changes }),
    })
  } catch (error) {
    if (!(error instanceof Error && error.message.includes('(404)')))
      throw error
  }
}
