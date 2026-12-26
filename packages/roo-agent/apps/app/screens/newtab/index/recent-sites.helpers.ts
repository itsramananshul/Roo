export interface RecentSite {
  name: string
  url: string
  host?: string
}

/** Trim raw `chrome.topSites` entries into the shape the row renders: keep the
 * title and url, extract the host for favicon lookup (left undefined when the
 * url can't be parsed), and cap the list at `max`. A page without a title goes
 * by its host. */
export function mapTopSitesToRecentSites(
  sites: readonly { url: string; title: string }[],
  max: number,
): RecentSite[] {
  return sites.slice(0, max).map((site) => {
    let host: string | undefined
    try {
      host = new URL(site.url).host
    } catch {
      // Unparseable url — the row falls back to a generic glyph.
    }
    return { name: site.title || host || site.url, url: site.url, host }
  })
}
