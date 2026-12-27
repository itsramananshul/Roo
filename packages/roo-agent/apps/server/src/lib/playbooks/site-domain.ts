/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Host normalisation shared by site playbooks and `site_rule` memory notes.
 *
 * Both stores key standing site knowledge by a lowercased host ("github.com")
 * and look it up from whatever URL the active tab shows. Keeping one rule for
 * "what host does this belong to" means a rule saved for `github.com` is seen
 * on `gist.github.com` and `www.github.com`, and that the two stores always
 * agree on which entries apply.
 */

const HOST_PATTERN = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * Turns user or model input ("GitHub.com", "https://www.github.com/x",
 * "*.github.com") into the stored host form, or null when it is not a host.
 * A leading `www.` is dropped so a rule written either way matches both.
 * Non-ASCII names are stored in the same punycode form a URL's host gives.
 */
export function normalizeDomain(
  input: string | null | undefined,
): string | null {
  if (!input) return null
  let value = input.trim().toLowerCase().normalize('NFC')
  if (!value) return null
  value = value.replace(/^\*\./, '')

  try {
    // Parsing as a URL also turns non-English host names into their ASCII form.
    value = value.includes('://')
      ? new URL(value).hostname
      : new URL(`http://${value}`).hostname
  } catch {
    return null
  }
  value = value
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
    .replace(/^\*\./, '')
    .replace(/^www\./, '')

  if (value === 'localhost' || IPV4_PATTERN.test(value)) return value
  if (!HOST_PATTERN.test(value) || !value.includes('.')) return null
  return value
}

/**
 * Every stored host that applies to `url`: the host itself and each parent
 * domain with at least two labels, most specific first. Returns an empty list
 * for non-web URLs (chrome://, file:, about:blank), which have no site.
 */
export function hostCandidates(url: string | null | undefined): string[] {
  if (!url) return []
  let hostname: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return []
    hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return []
  }
  if (!hostname) return []
  if (hostname === 'localhost' || IPV4_PATTERN.test(hostname)) {
    return [hostname]
  }
  if (hostname.startsWith('[')) return [hostname]

  const labels = hostname.split('.')
  const candidates: string[] = []
  for (let i = 0; i <= labels.length - 2; i++) {
    candidates.push(labels.slice(i).join('.'))
  }
  return candidates
}

/** The host to show for a URL ("github.com" for https://www.github.com/x). */
export function displayHost(url: string | null | undefined): string | null {
  const [host] = hostCandidates(url)
  return host ? host.replace(/^www\./, '') : null
}
