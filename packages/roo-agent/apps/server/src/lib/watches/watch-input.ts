/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Input rules shared by the /watches routes and the `watch_page` agent tool,
 * so a watch created either way obeys the same bounds.
 */

export const MIN_WATCH_INTERVAL_MINUTES = 1
/** One week. */
export const MAX_WATCH_INTERVAL_MINUTES = 7 * 24 * 60
export const DEFAULT_WATCH_INTERVAL_MINUTES = 60
export const MAX_WATCH_NAME_CHARS = 200
export const MAX_WATCH_SELECTOR_CHARS = 500

/**
 * Loopback ports that belong to Roo itself (its API server). A watch on them
 * would copy the user's memory, conversations or settings into watch diffs
 * and notifications, so they are refused. Set once at server start.
 */
const reservedLoopbackPorts = new Set<number>()

export function reserveWatchLoopbackPort(port: number): void {
  reservedLoopbackPorts.add(port)
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  )
}

/** True when the URL points at Roo's own API on this machine. */
export function isReservedWatchTarget(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (!isLoopbackHost(parsed.hostname)) return false
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  return reservedLoopbackPorts.has(port)
}

/**
 * The URL as stored, or null when it is not an http(s) page. Watches open the
 * URL in the user's browser, so browser-internal and file URLs are refused,
 * and so is Roo's own API.
 */
export function normalizeWatchUrl(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const url = parsed.toString()
  if (isReservedWatchTarget(url)) return null
  return url
}

/** A readable default name: host plus path, without the scheme. */
export function defaultWatchName(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.host}${path}`.slice(0, MAX_WATCH_NAME_CHARS)
  } catch {
    return url.slice(0, MAX_WATCH_NAME_CHARS)
  }
}
