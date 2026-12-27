import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { invalidateEverywhere } from '@/lib/query/invalidate-everywhere'
import { CHAT_PLATFORM_QUERY_KEYS } from '@/modules/chat/chat-platform-queries'
import {
  type BrowsingMemorySettings,
  type BrowsingMemorySettingsPatch,
  deleteAllBrowsingMemory,
  forgetSiteRecipes,
  getBrowsingMemorySettings,
  getSiteRecipeCount,
  setBrowsingMemorySitePaused,
  updateBrowsingMemorySettings,
} from './browsing-memory.api'
import { browsingMemoryEnabledHint } from './browsing-memory.storage'

/** Query keys for browsing memory; invalidate through these, never literals. */
export const BROWSING_MEMORY_QUERY_KEYS = {
  settings: ['browsing-memory', 'settings'] as const,
  siteRecipes: ['browsing-memory', 'site-recipes'] as const,
}

export function useBrowsingMemorySettings() {
  return useQuery({
    queryKey: BROWSING_MEMORY_QUERY_KEYS.settings,
    queryFn: getBrowsingMemorySettings,
  })
}

/** How many site steps the agent learned from chats are kept. */
export function useSiteRecipeCount() {
  return useQuery({
    queryKey: BROWSING_MEMORY_QUERY_KEYS.siteRecipes,
    queryFn: getSiteRecipeCount,
  })
}

/** Forgets every learned site step. */
export function useForgetSiteRecipes() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: forgetSiteRecipes,
    onSuccess: () =>
      invalidateEverywhere(queryClient, [
        BROWSING_MEMORY_QUERY_KEYS.siteRecipes,
      ]),
  })
}

/**
 * Settings, pause and delete mutations. Each writes the server's answer into
 * the cache and mirrors `enabled` to extension storage, where the background
 * capture listener reads it without asking the server on every page load.
 */
export function useBrowsingMemoryMutations() {
  const queryClient = useQueryClient()
  const accept = (settings: BrowsingMemorySettings) => {
    queryClient.setQueryData(BROWSING_MEMORY_QUERY_KEYS.settings, settings)
    void invalidateEverywhere(
      queryClient,
      [BROWSING_MEMORY_QUERY_KEYS.settings],
      { local: false },
    )
    void browsingMemoryEnabledHint.setValue(settings.enabled)
  }

  const update = useMutation({
    mutationFn: (patch: BrowsingMemorySettingsPatch) =>
      updateBrowsingMemorySettings(patch),
    onSuccess: accept,
  })
  const pause = useMutation({
    mutationFn: ({ host, paused }: { host: string; paused: boolean }) =>
      setBrowsingMemorySitePaused(host, paused),
    onSuccess: accept,
  })
  const deleteAll = useMutation({
    mutationFn: deleteAllBrowsingMemory,
    // Deleting every page forgets learned site steps and cached searches too.
    onSuccess: () => {
      queryClient.removeQueries({
        queryKey: CHAT_PLATFORM_QUERY_KEYS.searchPrefix,
      })
      return invalidateEverywhere(queryClient, [
        BROWSING_MEMORY_QUERY_KEYS.settings,
        BROWSING_MEMORY_QUERY_KEYS.siteRecipes,
      ])
    },
  })
  return { update, pause, deleteAll }
}
