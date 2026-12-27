import { useEffect, useState } from 'react'
import {
  changeProviders,
  type LlmHubProvider,
  loadProviders,
  loadSelectedProvider,
  saveSelectedProvider,
} from '@/lib/llm-hub/storage'
import { usePageShown } from '@/lib/use-page-shown'

/** @public */
export interface UseLlmHubProvidersReturn {
  providers: LlmHubProvider[]
  isLoading: boolean
  /** Adds a provider, or replaces `editing` with it. Rejects when not saved. */
  saveProvider: (
    provider: LlmHubProvider,
    editing?: LlmHubProvider,
  ) => Promise<void>
  /** Rejects when the change could not be saved. */
  deleteProvider: (provider: LlmHubProvider) => Promise<void>
}

/**
 * Where a provider is in the stored list now, or -1. Providers have no id, and
 * another settings tab may have changed the list since this one drew its rows,
 * so a row's position could point at a different provider.
 */
function indexOfProvider(
  providers: LlmHubProvider[],
  target: LlmHubProvider,
): number {
  return providers.findIndex(
    (provider) => provider.name === target.name && provider.url === target.url,
  )
}

/** @public */
export function useLlmHubProviders(): UseLlmHubProvidersReturn {
  const [providers, setProviders] = useState<LlmHubProvider[]>([])
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    loadProviders()
      .then(setProviders)
      .finally(() => setIsLoading(false))
  }, [])
  usePageShown(() => {
    loadProviders().then(setProviders)
  })

  const saveProvider = async (
    provider: LlmHubProvider,
    editing?: LlmHubProvider,
  ) => {
    setProviders(
      await changeProviders((current) => {
        const index = editing ? indexOfProvider(current, editing) : -1
        // One removed elsewhere while it was being edited is added back rather
        // than dropping what was typed.
        return index === -1
          ? [...current, provider]
          : current.with(index, provider)
      }),
    )
  }

  const deleteProvider = async (provider: LlmHubProvider) => {
    const selected = await loadSelectedProvider()
    let removed = -1
    setProviders(
      await changeProviders((current) => {
        const index = indexOfProvider(current, provider)
        if (index === -1 || current.length <= 1) return current
        removed = index
        return current.toSpliced(index, 1)
      }),
    )
    // Positions above the removed one moved down; keep the same chat selected.
    if (removed >= 0 && selected !== undefined && selected > removed) {
      await saveSelectedProvider(selected - 1)
    }
  }

  return {
    providers,
    isLoading,
    saveProvider,
    deleteProvider,
  }
}
