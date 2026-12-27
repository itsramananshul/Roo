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
    lastResult?: {
      result: 'ok' | 'failed'
      reason: string
      at: string
      version?: string
    } | null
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

/** Closing Roo for the install would, or may, stop running downloads. */
export class RunningDownloadsError extends Error {}

async function readError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as {
    error?: string
    downloads?: boolean
  }
  const message = body.error ?? `Request failed with status ${response.status}`
  return body.downloads
    ? new RunningDownloadsError(message)
    : new Error(message)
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

export async function startUpdateInstall(
  baseUrl: string,
  options: { force?: boolean; stopDownloads?: boolean } = {},
): Promise<{ started: true; platform: 'darwin' | 'win32' }> {
  const query = new URLSearchParams({
    ...(options.stopDownloads && { downloads: 'stop' }),
    ...(options.force && { force: '1' }),
  })
  const response = await fetch(`${baseUrl}/updates/install?${query}`, {
    method: 'POST',
  })
  if (!response.ok) throw await readError(response)
  return (await response.json()) as {
    started: true
    platform: 'darwin' | 'win32'
  }
}

/** The version this extension build belongs to, when the runtime says. */
export function runningExtensionVersion(): string | null {
  try {
    return chrome.runtime.getManifest().version ?? null
  } catch {
    return null
  }
}

function versionOf(value: string | null | undefined): string | null {
  const text = value?.trim().replace(/^v/i, '')
  return text || null
}

function parseVersion(
  value: string,
): { parts: number[]; prerelease: string[] } | null {
  const match =
    /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value)
  if (!match) return null
  const parts = (match[1] as string).split('.').map((part) => Number(part))
  if (parts.some((part) => !Number.isSafeInteger(part))) return null
  return {
    parts,
    prerelease: match[2] ? match[2].split('.') : [],
  }
}

function compareIdentifier(left: string, right: string): number {
  const ln = /^\d+$/.test(left) ? Number(left) : null
  const rn = /^\d+$/.test(right) ? Number(right) : null
  if (ln !== null && rn !== null) return ln === rn ? 0 : ln < rn ? -1 : 1
  if (ln !== null) return -1
  if (rn !== null) return 1
  return left === right ? 0 : left < right ? -1 : 1
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return -1
  if (right.length === 0) return 1
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const l = left[i]
    const r = right[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const order = compareIdentifier(l, r)
    if (order !== 0) return order
  }
  return 0
}

/** Orders two versions like the server's version-compare, null if unreadable. */
function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  const length = Math.max(left.parts.length, right.parts.length)
  for (let i = 0; i < length; i++) {
    const l = left.parts[i] ?? 0
    const r = right.parts[i] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  return comparePrerelease(left.prerelease, right.prerelease)
}

/** True when a notice names a version the running build already has. */
function noticeIsOld(latest: string, running: string | null | undefined) {
  const now = versionOf(running)
  if (!now) return false
  const order = compareVersions(latest, now)
  return order !== null && order <= 0
}

/** Drops a notice for a version the running build already has or passed. */
export function noticeForRunningVersion(
  notice: UpdateNotice | null,
  running: string | null | undefined,
): UpdateNotice | null {
  if (!notice) return null
  const latest = versionOf(notice.latest)
  return latest && noticeIsOld(latest, running) ? null : notice
}

/**
 * Turns a status into the stored notice: a notice when an update is known
 * to exist, null when the check knows there is none, and undefined (leave
 * the stored value alone) when the answer is unknown. When the status tells
 * the running version, a notice for that very version is cleared even if the
 * check itself failed.
 */
export function noticeFromStatus(
  status: UpdateStatus,
  previous?: UpdateNotice | null,
): UpdateNotice | null | undefined {
  if (status.available === true && status.latest) {
    return {
      latest: status.latest,
      current: status.current,
      checkedAt: status.checkedAt ?? new Date().toISOString(),
    }
  }
  if (status.available === false) return null
  if (
    previous &&
    versionOf(previous.latest) &&
    noticeIsOld(versionOf(previous.latest) as string, status.current)
  ) {
    return null
  }
  return undefined
}

/**
 * Whether the install started at `startedAt` (ms) has failed. An install that
 * fails its checks leaves Roo open, so the page has to notice it.
 *
 * When the page knows the result that was there before the install started,
 * any failed result that differs from it is this attempt's failure, whatever
 * its clock says. Without that snapshot, the result carries whole seconds.
 */
export function installFailedSince(
  status: UpdateStatus | undefined,
  startedAt: number,
  startedResult?: UpdateStatus['install']['lastResult'],
): boolean {
  const last = status?.install.lastResult
  if (last?.result !== 'failed') return false
  if (startedResult !== undefined) {
    const same =
      startedResult?.result === 'failed' &&
      startedResult.at === last.at &&
      startedResult.reason === last.reason
    if (!same) return true
  }
  return Date.parse(last.at) + 1000 > startedAt
}
