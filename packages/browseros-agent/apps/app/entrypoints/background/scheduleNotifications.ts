/**
 * System notifications raised by the background for scheduled tasks and page
 * watches, and what a click on one opens.
 *
 * The notification id carries what to open (`<kind>:<id>`), so a click still
 * resolves after the background worker was suspended and restarted between
 * showing the notification and the click. Both kinds open the Scheduled Tasks
 * page (app.html#/scheduled), which reads `tab` and `run` / `watch` from its
 * query string to land on the right result.
 */

const RUN_FAILED_PREFIX = 'schedule-run-failed:'
const WATCH_CHANGED_PREFIX = 'page-watch-changed:'
/** Several watches changed in one poll: one notification for all of them. */
const WATCHES_CHANGED_PREFIX = 'page-watches-changed:'

const ICON_PATH = '/icon/128.png'

function scheduledPageUrl(params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString()
  return chrome.runtime.getURL(`/app.html#/scheduled?${query}`)
}

async function show(id: string, title: string, message: string) {
  await chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL(ICON_PATH),
    title,
    // Notification bodies are short; the full text is a click away.
    message: message.length > 240 ? `${message.slice(0, 237)}…` : message,
    priority: 1,
  })
}

export async function notifyRunFailed(options: {
  runId: string
  jobName: string
  error: string
  attempts: number
}): Promise<void> {
  const tried =
    options.attempts > 1 ? ` after ${options.attempts} attempts` : ''
  await show(
    `${RUN_FAILED_PREFIX}${options.runId}`,
    `Scheduled task failed: ${options.jobName}`,
    `Failed${tried}: ${options.error}`,
  )
}

export async function notifyWatchChanged(options: {
  watchId: string
  checkId: string
  name: string
  summary: string
}): Promise<void> {
  await show(
    `${WATCH_CHANGED_PREFIX}${options.watchId}:${options.checkId}`,
    `Page changed: ${options.name}`,
    options.summary,
  )
}

export async function notifyWatchesChanged(options: {
  /** Unique per poll, e.g. the server time of that poll. */
  groupId: string
  names: string[]
}): Promise<void> {
  await show(
    `${WATCHES_CHANGED_PREFIX}${options.groupId}`,
    `${options.names.length} watched pages changed`,
    options.names.join(', '),
  )
}

/** Target of a clicked notification id, or null for one this module did not raise. */
export function notificationTarget(id: string): string | null {
  if (id.startsWith(RUN_FAILED_PREFIX)) {
    return scheduledPageUrl({
      tab: 'results',
      run: id.slice(RUN_FAILED_PREFIX.length),
    })
  }
  if (id.startsWith(WATCHES_CHANGED_PREFIX)) {
    return scheduledPageUrl({ tab: 'watches' })
  }
  if (id.startsWith(WATCH_CHANGED_PREFIX)) {
    const watchId = id.slice(WATCH_CHANGED_PREFIX.length).split(':')[0]
    return scheduledPageUrl({ tab: 'watches', watch: watchId })
  }
  return null
}

let clicksRegistered = false

/** Registers the click handler once per background worker. */
export function registerScheduleNotificationClicks(): void {
  if (clicksRegistered) return
  clicksRegistered = true
  chrome.notifications.onClicked.addListener((id) => {
    const url = notificationTarget(id)
    if (!url) return
    void chrome.tabs.create({ url })
    void chrome.notifications.clear(id)
  })
}
