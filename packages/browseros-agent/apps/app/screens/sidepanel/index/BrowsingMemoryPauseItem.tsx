import { useQuery } from '@tanstack/react-query'
import { History, PauseCircle } from 'lucide-react'
import type { FC } from 'react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import {
  isSitePaused,
  siteForUrl,
} from '@/modules/browsing-memory/browsing-memory.helpers'
import {
  useBrowsingMemoryMutations,
  useBrowsingMemorySettings,
} from '@/modules/browsing-memory/browsing-memory.hooks'

const ACTIVE_SITE_QUERY_KEY = ['browsing-memory', 'active-site'] as const

async function readActiveSite(): Promise<string | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab || tab.incognito) return null
  return siteForUrl(tab.url)
}

/**
 * "Pause memory on this site" in the side panel's More menu. Shown only while
 * browsing memory is on and the active tab is a web page. The pause is stored
 * on the server (settings.pausedHosts) and listed under Settings > Memory,
 * where it can also be lifted. The menu content mounts on open, so the active
 * tab is re-read every time the menu opens.
 */
export const BrowsingMemoryPauseItem: FC = () => {
  const { data: settings } = useBrowsingMemorySettings()
  const { data: site } = useQuery({
    queryKey: ACTIVE_SITE_QUERY_KEY,
    queryFn: readActiveSite,
    staleTime: 0,
  })
  const { pause } = useBrowsingMemoryMutations()

  if (!settings?.enabled || !site) return null
  const paused = isSitePaused(site, settings.pausedHosts)
  // Lift the entry that actually covers this site, which may be a parent
  // domain paused from another page.
  const pausedEntry =
    settings.pausedHosts.find((host) => isSitePaused(site, [host])) ?? site

  return (
    <DropdownMenuItem
      disabled={pause.isPending}
      onSelect={() =>
        pause.mutate(
          paused
            ? { host: pausedEntry, paused: false }
            : { host: site, paused: true },
        )
      }
    >
      {paused ? (
        <History className="h-4 w-4" />
      ) : (
        <PauseCircle className="h-4 w-4" />
      )}
      <span className="truncate">
        {paused ? `Remember ${site} again` : `Pause memory on ${site}`}
      </span>
    </DropdownMenuItem>
  )
}
