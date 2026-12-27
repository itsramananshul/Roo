import { getAgentServerUrl } from '@/lib/browser/helpers'
import { updateNoticeStorage } from '@/lib/updates/update-notice-storage'
import {
  fetchUpdateStatus,
  noticeForRunningVersion,
  noticeFromStatus,
  runningExtensionVersion,
} from '@/lib/updates/updates'

/**
 * Background update checks: once shortly after the browser starts and every
 * six hours after that, via chrome.alarms so the MV3 worker need not stay
 * alive. Results land in `updateNoticeStorage`, which the side panel badge
 * watches. The one-minute startup delay matters: launch.sh starts the
 * browser before the server, so an immediate check would find no server.
 */

const PERIODIC_ALARM = 'roo-update-check'
const STARTUP_ALARM = 'roo-update-check-startup'
const CHECK_PERIOD_MINUTES = 6 * 60
const STARTUP_DELAY_MINUTES = 1

async function runCheck(refresh: boolean): Promise<void> {
  try {
    const baseUrl = await getAgentServerUrl()
    const status = await fetchUpdateStatus(baseUrl, { refresh })
    const notice = noticeFromStatus(status)
    if (notice !== undefined) await updateNoticeStorage.setValue(notice)
  } catch {
    // Server not reachable yet or the check failed: keep what was known.
    // The next alarm retries; the settings page shows the error explicitly.
  }
}

export const updateChecks = () => {
  // The notice comes from the previous build. Do not show it for the version
  // that was just installed while the first check is still waiting or offline.
  void updateNoticeStorage.getValue().then((notice) => {
    const kept = noticeForRunningVersion(notice, runningExtensionVersion())
    if (kept !== notice) return updateNoticeStorage.setValue(kept)
  })

  // The worker restarts often; only create the periodic alarm when missing,
  // or every wake-up would push the next check further away.
  void chrome.alarms.get(PERIODIC_ALARM).then((existing) => {
    if (!existing) {
      void chrome.alarms.create(PERIODIC_ALARM, {
        delayInMinutes: STARTUP_DELAY_MINUTES,
        periodInMinutes: CHECK_PERIOD_MINUTES,
      })
    }
  })

  chrome.runtime.onStartup.addListener(() => {
    void chrome.alarms.create(STARTUP_ALARM, {
      delayInMinutes: STARTUP_DELAY_MINUTES,
    })
  })

  chrome.alarms.onAlarm.addListener((alarm) => {
    // The server caches a check for an hour, so the startup pass reuses a
    // fresh result; the six-hourly pass asks it to go back to GitHub.
    if (alarm.name === STARTUP_ALARM) void runCheck(false)
    if (alarm.name === PERIODIC_ALARM) void runCheck(true)
  })
}
