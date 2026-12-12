export type HomeLlmRoutingMode = 'wait' | 'inline-chat' | 'sidepanel'

export function resolveHomeLlmRoutingMode({
  capabilitiesLoading,
  supportsInlineChat,
}: {
  capabilitiesLoading: boolean
  supportsInlineChat: boolean
}): HomeLlmRoutingMode {
  if (capabilitiesLoading) return 'wait'
  return supportsInlineChat ? 'inline-chat' : 'sidepanel'
}

/**
 * The chat target a home send goes to, or null when it cannot go anywhere
 * yet (nothing picked, LLM routing still loading, or the pick is gone). The
 * composer keeps the draft when this is null.
 */
export function findHomeSendTarget<T extends { kind: string; id: string }>({
  selectedProvider,
  chatTargets,
  llmRoutingMode,
}: {
  selectedProvider: { kind: string; id: string } | null | undefined
  chatTargets: readonly T[]
  llmRoutingMode: HomeLlmRoutingMode
}): T | null {
  if (!selectedProvider) return null
  if (selectedProvider.kind === 'llm' && llmRoutingMode === 'wait') return null
  return (
    chatTargets.find(
      (entry) =>
        entry.kind === selectedProvider.kind &&
        entry.id === selectedProvider.id,
    ) ?? null
  )
}
