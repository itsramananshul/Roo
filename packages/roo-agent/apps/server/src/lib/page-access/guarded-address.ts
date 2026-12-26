/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PagePurpose } from '@roo/browser-mcp/tools/page-gate'
import { isRooExtensionOrigin } from '../../api/utils/cors'

/**
 * The addresses an agent opens only after the user's yes in Auto and Manual
 * mode: Roo's own pages, where every setting can be changed, and files on
 * this computer. Roo's new tab page and the browser's own pages
 * (chrome://settings, extensions and the like) open freely, but are changed
 * only after a yes.
 */
export type GuardedAddress =
  | { kind: 'own-page' | 'browser-page'; key: string; shown: string }
  | {
      kind: 'file'
      key: string
      shown: string
      /** Undefined when the address names no path on this computer. */
      path?: string
    }

/** One yes covers all of Roo's own pages: they are one app. */
const OWN_PAGES_KEY = 'own-pages'

/** One yes covers changes in all of the browser's pages, for the same reason. */
const BROWSER_PAGES_KEY = 'browser-pages'

/** Schemes that show or wrap the address after them. */
const WRAPPER = /^(?:view-source|blob|filesystem):/i

/** chrome:// hosts the browser answers with a page of Roo's own. */
const OWN_CHROME_HOSTS: ReadonlySet<string> = new Set([
  'roo',
  'newtab',
  'new-tab-page',
])

/**
 * Where Roo's new tab page and its tour of features are in the app. The app
 * shows its settings and chats under the same page, further along after the #.
 */
const START_PAGES: ReadonlySet<string> = new Set([
  '',
  '#',
  '#/',
  '#/home',
  '#/features',
])

/** `C:\file` and `\\server\file`, which Chromium opens as files on Windows. */
const WINDOWS_DRIVE = /^[a-z][:|][\\/]/i
const WINDOWS_SHARE = /^(?:\\\\|\/\/)/

/** Browser schemes that name a host, which the browser reads leniently. */
const HOST_SCHEME = /^(chrome|chrome-extension|devtools):[\\/]*/i

/** What `raw` leads to, or null when `purpose` needs no question there. */
export function guardedAddress(
  raw: string,
  purpose: PagePurpose = 'open',
): GuardedAddress | null {
  const text = unwrap(raw)
  const scheme = HOST_SCHEME.exec(text)
  if (scheme) {
    const rest = text.slice(scheme[0].length)
    const name = scheme[1].toLowerCase()
    const shown = `${name}://${rest}`
    if (isOwnPage(name, rest)) {
      if (purpose === 'open' && isStartPage(name, rest)) return null
      return { kind: 'own-page', key: OWN_PAGES_KEY, shown }
    }
    return name === 'chrome' && purpose === 'change'
      ? { kind: 'browser-page', key: BROWSER_PAGES_KEY, shown }
      : null
  }
  const url = parse(text)
  return url?.protocol === 'file:' ? fileAddress(url) : null
}

/** Reads an address the way the browser does before it opens it. */
function unwrap(raw: string): string {
  // Browsers drop tabs and line breaks, and blanks around the address.
  let text = trimBlanks(raw.replace(/[\t\n\r]/g, ''))
  while (WRAPPER.test(text)) text = trimBlanks(text.replace(WRAPPER, ''))
  if (WINDOWS_DRIVE.test(text)) return `file:///${text[0]}:${text.slice(2)}`
  if (WINDOWS_SHARE.test(text)) return `file:${text}`
  // about:newtab is another spelling of chrome://newtab.
  return text.replace(/^about:[\\/]*(?!blank|srcdoc)/i, 'chrome://')
}

/** Cuts spaces and control characters off both ends. */
function trimBlanks(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && text.charCodeAt(start) <= 0x20) start++
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end--
  return text.slice(start, end)
}

function parse(text: string): URL | null {
  try {
    return new URL(text)
  } catch {
    return null
  }
}

function isOwnPage(scheme: string, rest: string): boolean {
  // Developer tools can be pointed at any page, Roo's own included.
  if (scheme === 'devtools') return true
  // Read as a web address, the host is normalised as the browser does it.
  const host = parse(`https://${rest}`)?.hostname
  if (!host) return false
  return scheme === 'chrome'
    ? OWN_CHROME_HOSTS.has(host)
    : isRooExtensionOrigin(`chrome-extension://${host}`)
}

/** Only what is known to hold no settings, keys or chats counts as one. */
function isStartPage(scheme: string, rest: string): boolean {
  const url = parse(`https://${rest}`)
  if (!url || scheme === 'devtools') return false
  const path =
    scheme === 'chrome-extension'
      ? '/app.html'
      : url.hostname === 'roo'
        ? '/home'
        : '/'
  return url.pathname === path && !url.search && START_PAGES.has(url.hash)
}

function fileAddress(url: URL): GuardedAddress {
  // The part after ? or # does not change which file it is.
  url.search = ''
  url.hash = ''
  try {
    const path = resolve(fileURLToPath(url))
    return { kind: 'file', key: `file:${path}`, shown: path, path }
  } catch {
    return { kind: 'file', key: url.href, shown: url.href }
  }
}
