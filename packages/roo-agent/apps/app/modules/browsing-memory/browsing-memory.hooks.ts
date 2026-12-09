import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type BrowsingMemorySettings,
  type BrowsingMemorySettingsPatch,
  deleteAllBrowsingMemory,
  getBrowsingMemorySettings,
  setBrowsingMemorySitePaused,
  updateBrowsingMemorySettings,
} from './browsing-memory.api'
import { browsingMemoryEnabledHint } from './browsing-memory.storage'

/** Query keys for browsing memory; invalidate through these, never literals. */
export const BROWSING_MEMORY_QUERY_KEYS = {
  settings: ['browsing-memory', 'settings'] as const,
}

export function useBrowsingMemorySettings() {
  return useQuery({
    queryKey: BROWSING_MEMORY_QUERY_KEYS.settings,
    queryFn: getBrowsingMemorySettings,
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
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: BROWSING_MEMORY_QUERY_KEYS.settings,
      }),
  })
  return { update, pause, deleteAll }
}
