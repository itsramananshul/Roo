/**
 * Client side of Roo's GitHub-release updater (server: src/lib/updates and
 * routes/updates.ts). The server owns the check, its cache, the download and
 * the install; the extension only reads status and triggers actions.
 *
 * Shapes mirror `UpdateStatus` in the server's update-service.ts. They are
 * repeated here rather than imported so the panel does not pull server types.
 */

export interface UpdateStatus {
  repo: string
  current: string | null
  currentSource: 'bundle' | 'server' | 'unknown'
  latest: string | null
  /** null is "unknown": the check failed or a version could not be read. */
  available: boolean | null
  notes: string | null
  releaseName: string | null
  releaseUrl: string | null
  publishedAt: string | null
  asset: { name: string; size: number; url: string; sha256?: string } | null
  checkedAt: string | null
  error?: string
  errorKind?: string
  download: {
    phase: 'idle' | 'downloading' | 'ready' | 'failed'
    version: string | null
    received: number
    total: number
    digestVerified?: boolean
    error?: string
  }
  install: {
    supported: boolean
    reason?: string
    bundlePath?: string | null
    lastResult?: { result: 'ok' | 'failed'; reason: string; at: string } | null
  }
}

/**
 * What the background check last learned, for the "Update available" badge.
 * Only a successful check writes it, so a failed one never hides or invents
 * an update.
 */
export interface UpdateNotice {
  latest: string
  current: string | null
  checkedAt: string
}

async function readError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  return new Error(
    body.error ?? `Request failed with status ${response.status}`,
  )
}

export async function fetchUpdateStatus(
  baseUrl: string,
  options: { refresh?: boolean } = {},
): Promise<UpdateStatus> {
  const query = options.refresh ? '?refresh=1' : ''
  const response = await fetch(`${baseUrl}/updates/status${query}`)
  if (!response.ok) throw await readError(response)
  return (await response.json()) as UpdateStatus
}

export async function startUpdateDownload(
  baseUrl: string,
): Promise<UpdateStatus> {
  const response = await fetch(`${baseUrl}/updates/download`, {
    method: 'POST',
  })
  if (!response.ok) throw await readError(response)
  return (await response.json()) as UpdateStatus
}

/** Closing Roo for the install would stop the browser's running downloads. */
export class RunningDownloadsError extends Error {
  constructor(count: number) {
    super(
      count === 1
        ? 'A download is still running and would stop. Let it finish, then install.'
        : `${count} downloads are still running and would stop. Let them finish, then install.`,
    )
  }
}

export async function startUpdateInstall(
  baseUrl: string,
  options: { force?: boolean } = {},
): Promise<{ started: true; platform: 'darwin' | 'win32' }> {
  const query = options.force ? '?force=1' : ''
  const response = await fetch(`${baseUrl}/updates/install${query}`, {
    method: 'POST',
  })
  if (!response.ok) throw await readError(response)
  return (await response.json()) as {
    started: true
    platform: 'darwin' | 'win32'
  }
}

/**
 * Turns a status into the stored notice: a notice when an update is known
 * to exist, null when the check knows there is none, and undefined (leave
 * the stored value alone) when the answer is unknown.
 */
export function noticeFromStatus(
  status: UpdateStatus,
): UpdateNotice | null | undefined {
  if (status.available === true && status.latest) {
    return {
      latest: status.latest,
      current: status.current,
      checkedAt: status.checkedAt ?? new Date().toISOString(),
    }
  }
  if (status.available === false) return null
  return undefined
}

/**
 * Whether the install started at `startedAt` (ms) has failed. An install that
 * fails its checks leaves Roo open, so the page has to notice it. The result
 * carries whole seconds.
 */
export function installFailedSince(
  status: UpdateStatus | undefined,
  startedAt: number,
): boolean {
  const last = status?.install.lastResult
  return last?.result === 'failed' && Date.parse(last.at) + 1000 > startedAt
}
