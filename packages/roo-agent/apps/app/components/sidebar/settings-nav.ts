/** A settings page in the sidebar, as far as search needs to know it. */
export interface SettingsNavItem {
  name: string
  to: string
  /** Extra words the search matches, e.g. "theme" for Appearance. */
  keywords?: string
}

export interface SettingsNavSection<
  T extends SettingsNavItem = SettingsNavItem,
> {
  label: string
  items: T[]
}

/**
 * The sections whose pages match every word of the query, in the name, the
 * section label or the keywords. An empty query keeps everything.
 */
export function filterSettingsSections<S extends SettingsNavSection>(
  sections: S[],
  query: string,
): S[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return sections.filter((s) => s.items.length > 0)
  return sections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => {
        const haystack =
          `${item.name} ${section.label} ${item.keywords ?? ''}`.toLowerCase()
        return words.every((w) => haystack.includes(w))
      }),
    }))
    .filter((section) => section.items.length > 0)
}
