/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The downloads that closing the browser would stop, in every open profile.
 *
 * An extension only sees the downloads of its own profile, so each profile's
 * Roo extension is asked. Roo does not run in Incognito and guest windows, and
 * an extension may be stuck: what nobody can answer for is `unseen`.
 */

import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  MAC_EXTENSION_ORIGIN,
  NATIVE_EXTENSION_ORIGIN,
} from '../../api/utils/cors'

export interface OpenDownloads {
  running: number
  paused: number
  /** A window or profile could not be asked, so more may be running. */
  unseen: boolean
}

/** The part of the DevTools connection that is needed here. */
export type DownloadsBrowser = Pick<ProtocolApi, 'Browser' | 'Target'> & {
  session(sessionId: string): Pick<ProtocolApi, 'Runtime'>
}

const ANSWER_TIMEOUT_MS = 5000
const SEARCH = `chrome.downloads.search({ state: 'in_progress' })
  .then((items) => items.map((item) => item.paused))`

/** One entry per unfinished download of the profile: whether it is paused. */
async function askExtension(
  browser: DownloadsBrowser,
  targetId: string,
): Promise<boolean[]> {
  const { sessionId } = await browser.Target.attachToTarget({
    targetId,
    flatten: true,
  })
  try {
    const { result } = await browser.session(sessionId).Runtime.evaluate({
      expression: SEARCH,
      awaitPromise: true,
      returnByValue: true,
    })
    if (!Array.isArray(result.value)) throw new Error('no list of downloads')
    return result.value
  } finally {
    browser.Target.detachFromTarget({ sessionId }).catch(() => {})
  }
}

async function askEveryProfile(
  browser: DownloadsBrowser,
): Promise<OpenDownloads> {
  const [{ profiles }, { targetInfos }] = await Promise.all([
    browser.Browser.getProfiles(),
    browser.Target.getTargets(),
  ])
  // Incognito and guest windows are not in the list of profiles.
  const open = new Set([
    ...profiles.filter((p) => p.loaded).map((p) => p.browserContextId),
    ...targetInfos
      .filter((target) => target.type === 'page')
      .map((target) => target.browserContextId),
  ])
  const answers = await Promise.all(
    [...open].map(async (profile) => {
      const extension = targetInfos.find(
        (target) =>
          target.browserContextId === profile &&
          target.type === 'service_worker' &&
          [MAC_EXTENSION_ORIGIN, NATIVE_EXTENSION_ORIGIN].some((origin) =>
            target.url.startsWith(`${origin}/`),
          ),
      )
      if (!extension) return null
      return Promise.race([
        askExtension(browser, extension.targetId),
        Bun.sleep(ANSWER_TIMEOUT_MS).then(() => null),
      ]).catch(() => null)
    }),
  )
  const paused = answers.flatMap((answer) => answer ?? [])
  return {
    running: paused.filter((isPaused) => !isPaused).length,
    paused: paused.filter(Boolean).length,
    unseen: answers.includes(null),
  }
}

export async function findOpenDownloads(
  browser: DownloadsBrowser | undefined,
): Promise<OpenDownloads> {
  const unknown = { running: 0, paused: 0, unseen: true }
  if (!browser) return unknown
  return Promise.race([
    askEveryProfile(browser),
    Bun.sleep(2 * ANSWER_TIMEOUT_MS).then(() => unknown),
  ]).catch(() => unknown)
}
