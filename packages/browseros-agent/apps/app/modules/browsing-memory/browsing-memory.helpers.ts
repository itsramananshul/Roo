/**
 * Pure rules for browsing memory on the extension side: which tab loads are
 * worth telling the server about, how a site is named for the pause toggle,
 * and how the exclusion textarea maps to a list. The server re-checks every
 * URL rule; these only avoid pointless requests and keep the UI consistent.
 */

/** Retention choices offered in settings, in days. */
export const RETENTION_OPTIONS = [7, 30, 90, 180, 365] as const

/**
 * True for an ordinary web page in a normal window. Incognito tabs, browser
 * pages (chrome://, extension pages, about:, file:) and Roo's own local
 * server are never sent.
 */
export function isCapturableTab(
  tab: { url?: string; incognito?: boolean },
  agentServerUrl?: string,
): boolean {
  if (tab.incognito) return false
  if (!tab.url) return false
  let parsed: URL
  try {
    parsed = new URL(tab.url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (agentServerUrl) {
    try {
      if (parsed.origin === new URL(agentServerUrl).origin) return false
    } catch {}
  }
  return true
}

/** The site a pause applies to: the hostname without a leading "www.". */
export function siteForUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.hostname.toLowerCase().replace(/^www\./, '') || null
  } catch {
    return null
  }
}

/** Whether `site` is covered by one of the paused suffixes. */
export function isSitePaused(site: string, pausedHosts: string[]): boolean {
  return pausedHosts.some(
    (paused) => site === paused || site.endsWith(`.${paused}`),
  )
}

/** One domain per line (commas also split); blanks dropped, order kept. */
export function parseDomainLines(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[\n,]/)) {
    const value = raw.trim().toLowerCase()
    if (value && !out.includes(value)) out.push(value)
  }
  return out
}
