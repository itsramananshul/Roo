/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Which pages browsing memory may index, decided from the URL alone.
 *
 * Page-level checks (password fields, payment forms) happen later, in the
 * page probe, because only the loaded document can answer them. Everything
 * here is pure so the rules are testable without a browser.
 *
 * The domain exclusion list is user data, not policy baked into code:
 * DEFAULT_EXCLUDED_DOMAINS only seeds the settings row, and the user can add
 * to it or remove any entry from Settings > Memory.
 */

import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { isReservedWatchTarget } from '../watches/watch-input'

/**
 * Shipped, editable defaults: banking, payments, health and government.
 * Each entry is a domain suffix, so "gov" covers every *.gov host and
 * "chase.com" covers chase.com and its subdomains.
 */
export const DEFAULT_EXCLUDED_DOMAINS: readonly string[] = [
  // Government
  'gov',
  'mil',
  'gov.uk',
  'gc.ca',
  'gov.au',
  'gov.in',
  'europa.eu',
  // Banking and payments
  'paypal.com',
  'venmo.com',
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citi.com',
  'capitalone.com',
  'usbank.com',
  'americanexpress.com',
  'discover.com',
  'schwab.com',
  'fidelity.com',
  'vanguard.com',
  'hsbc.com',
  'barclays.co.uk',
  'revolut.com',
  'wise.com',
  'stripe.com',
  'coinbase.com',
  // Health
  'mychart.com',
  'mychart.org',
  'patient.info',
  'kp.org',
  'healthcare.gov',
  'nhs.uk',
  'zocdoc.com',
  'teladoc.com',
  'goodrx.com',
  // Accounts and password managers
  'accounts.google.com',
  'login.microsoftonline.com',
  'appleid.apple.com',
  '1password.com',
  'bitwarden.com',
  'lastpass.com',
]

/** Bounds on the user-editable lists, so a paste cannot bloat the settings row. */
export const MAX_EXCLUDED_DOMAINS = 500
export const MAX_DOMAIN_CHARS = 253

/**
 * Normalises one list entry: lowercase, no scheme, path, port, leading "*."
 * or dots. Returns null for something that is not a domain suffix.
 */
export function normalizeDomainEntry(raw: string): string | null {
  let value = raw.trim().toLowerCase()
  if (!value) return null
  if (value.includes('://')) {
    try {
      value = new URL(value).hostname
    } catch {
      return null
    }
  }
  value = value
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\*\./, '')
    .replace(/^\.+|\.+$/g, '')
  // One spelling per name: pasted text may hold "ü" as "u" plus an accent.
  value = value.normalize('NFC')
  if (!value || value.length > MAX_DOMAIN_CHARS) return null
  if (/^\[[0-9a-f:.]+\]$/i.test(value)) {
    return isIP(value.slice(1, -1)) === 6 ? value.toLowerCase() : null
  }
  // Marks and joiners are part of names in scripts such as Hindi and Thai.
  if (
    !/^[\p{L}\p{M}\p{N}\p{Join_C}_-]+(\.[\p{L}\p{M}\p{N}\p{Join_C}_-]+)*$/u.test(
      value,
    )
  ) {
    return null
  }
  return value
}

/**
 * The entries, blank ones aside, that do not name exactly one site. A space or
 * semicolon may separate a second site, which "https://a.com/ https://b.com/"
 * would otherwise lose as part of the first one's path.
 */
export function unreadableDomainEntries(entries: readonly string[]): string[] {
  return entries.filter((entry) => {
    const text = entry.trim()
    return text && (/[\s;]/.test(text) || !normalizeDomainEntry(text))
  })
}

/** De-duplicated, normalised entries in their original order. */
export function normalizeDomainList(entries: readonly string[]): string[] {
  const out: string[] = []
  for (const entry of entries) {
    const normalized = normalizeDomainEntry(entry)
    if (normalized && !out.includes(normalized)) out.push(normalized)
    if (out.length >= MAX_EXCLUDED_DOMAINS) break
  }
  return out
}

/**
 * A list entry as URLs spell it: "bücher.de" is "xn--bcher-kva.de" in every
 * visited address and stored host. Empty when no address can have that name.
 */
export function toUrlHost(name: string): string {
  return /[^\x20-\x7e]/.test(name) ? domainToASCII(name) : name
}

/** True when `host`, taken from a URL, is `suffix` or one of its subdomains. */
export function hostMatchesSuffix(host: string, suffix: string): boolean {
  const ascii = toUrlHost(suffix)
  if (!ascii) return false
  return host === ascii || host.endsWith(`.${ascii}`)
}

/** The lowercased hostname of an http(s) URL, without a trailing dot. */
export function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.hostname.toLowerCase().replace(/\.$/, '') || null
  } catch {
    return null
  }
}

export type CaptureSkipReason =
  | 'disabled'
  | 'agent-opened'
  | 'not-web-page'
  | 'roo-internal'
  | 'excluded-domain'
  | 'paused-site'
  | 'password-field'
  | 'payment-form'
  | 'navigated-away'
  | 'tab-unavailable'
  | 'empty'

export type UrlEligibility =
  | { ok: true; host: string; url: string }
  | { ok: false; reason: CaptureSkipReason; host?: string }

export interface ExclusionSettings {
  excludedDomains: readonly string[]
  pausedHosts: readonly string[]
}

/**
 * Decides from the URL whether a visit may be indexed. Only http(s) pages
 * qualify, so chrome://, extension, file and data URLs never do; Roo's own
 * local API is refused too. The fragment is dropped so in-page anchors of one
 * article share a row.
 */
export function checkUrlEligibility(
  rawUrl: string,
  settings: ExclusionSettings,
): UrlEligibility {
  const host = hostOf(rawUrl)
  if (!host) return { ok: false, reason: 'not-web-page' }
  let url: string
  try {
    const parsed = new URL(rawUrl)
    parsed.hash = ''
    url = parsed.toString()
  } catch {
    return { ok: false, reason: 'not-web-page' }
  }
  if (isReservedWatchTarget(url)) return { ok: false, reason: 'roo-internal' }
  if (
    settings.excludedDomains.some((suffix) => hostMatchesSuffix(host, suffix))
  ) {
    return { ok: false, reason: 'excluded-domain', host }
  }
  if (settings.pausedHosts.some((paused) => hostMatchesSuffix(host, paused))) {
    return { ok: false, reason: 'paused-site', host }
  }
  return { ok: true, host, url }
}
