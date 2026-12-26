import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Provider } from '@/components/chat/chatComponentTypes'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import { useAcpAgents } from '@/modules/agents/agents.hooks'
import { useLlmProviders } from '@/modules/llm-providers/llm-providers.hooks'
import { toProviderOption } from './chat-session-request'
import {
  buildSidepanelChatTargets,
  resolveSidepanelChatTarget,
  type SidepanelChatTarget,
} from './sidepanel-chat-targets'

/**
 * Single source of truth for the selected chat target across every surface that
 * picks one (the sidebar, the home composer, and anything added later). Builds
 * the targets from providers plus agents and resolves the chosen one, with a
 * non-destructive fallback when it names nothing.
 *
 * The choice is the server's default pointer and nothing else. It used to be
 * mirrored into extension storage as well, which bought a live broadcast
 * between surfaces at the cost of two records of one fact: the copies drifted
 * whenever a row was written in one surface and read in another, and a repair
 * pass existed to reconcile them. The provider revision signal broadcasts the
 * same way for free, so the mirror only ever added the drift.
 */
export function useChatTargetSelection() {
  const {
    providers: llmProviders,
    selectedProvider: selectedLlmProvider,
    storedDefaultTargetId,
    setDefaultProvider,
    isLoading: isLoadingProviders,
    isUnavailable: providersUnavailable,
  } = useLlmProviders()
  const {
    agents,
    loading: isLoadingAgents,
    settled: agentsSettled,
  } = useAcpAgents()

  const chatTargets = useMemo(
    () =>
      buildSidepanelChatTargets({
        providers: llmProviders,
        agents,
      }),
    [llmProviders, agents],
  )
  const providerOptions = useMemo(
    () => chatTargets.map(toProviderOption),
    [chatTargets],
  )

  // Both lists have to have settled before absence means anything. Reading it
  // mid-load would tell someone their provider is gone every cold start.
  const isSettled = !isLoadingProviders && agentsSettled
  // A list that failed to load says nothing about what was deleted.
  const areTargetsKnown = isSettled && !providersUnavailable

  // The stored id verbatim, not the one resolved through the LLM-only list.
  // Resolving first replaced a default naming a coding agent with the first
  // provider, so a profile chatted with something the user never chose. The
  // resolver falls back on its own when this names nothing.
  const defaultChatTarget = useMemo(
    () =>
      resolveSidepanelChatTarget({
        targets: chatTargets,
        defaultTargetId: storedDefaultTargetId,
      }),
    [chatTargets, storedDefaultTargetId],
  )

  // A restored conversation is pinned to the agent that ran it. The pin drives
  // what this surface shows and sends to, but it is a view, not a choice:
  // writing it back as the default made opening an old chat silently replace
  // the agent the user had saved for every new one.
  const [conversationTarget, setConversationTarget] = useState<
    SidepanelChatTarget | undefined
  >(undefined)

  const selectedChatTarget = useMemo(() => {
    if (!conversationTarget) return defaultChatTarget
    // Re-resolve against the live targets so an edited model or renamed agent
    // is read fresh; the stored object covers the lists reloading.
    const live = chatTargets.find(
      (entry) =>
        entry.kind === conversationTarget.kind &&
        entry.id === conversationTarget.id,
    )
    if (live) return live
    // Deleted while its chat is open: nothing can be sent to it anymore.
    return areTargetsKnown ? defaultChatTarget : conversationTarget
  }, [chatTargets, conversationTarget, defaultChatTarget, areTargetsKnown])
  const selectedProvider = useMemo(
    () => (selectedChatTarget ? toProviderOption(selectedChatTarget) : null),
    [selectedChatTarget],
  )

  const selectedLlmProviderRef = useRef<LlmProviderConfig | null>(
    selectedLlmProvider,
  )
  const selectedChatTargetRef = useRef<SidepanelChatTarget | undefined>(
    selectedChatTarget,
  )

  // selectedLlmProvider is memoized in useLlmProviders (stable reference until it
  // actually changes), so a plain effect fires exactly when it changes. Not
  // useDeepCompareEffect: its single dep is null before providers load, and that
  // library throws when every dependency is a primitive.
  useEffect(() => {
    selectedLlmProviderRef.current = selectedLlmProvider
  }, [selectedLlmProvider])

  useEffect(() => {
    selectedChatTargetRef.current = selectedChatTarget
  }, [selectedChatTarget])

  const selectChatTarget = useCallback(
    async (target: SidepanelChatTarget | undefined) => {
      selectedChatTargetRef.current = target
      // The pick replaces any conversation pin. Keeping it as the pin too holds
      // the display on what was just chosen while the server round-trip that
      // saves it lands, instead of flashing back to the previous default.
      setConversationTarget(target)
      if (target) await setDefaultProvider(target.id)
    },
    [setDefaultProvider],
  )

  /** Shows a restored conversation on its own agent without saving the choice. */
  const showConversationTarget = useCallback((target: SidepanelChatTarget) => {
    selectedChatTargetRef.current = target
    setConversationTarget(target)
  }, [])

  /**
   * Drops the pin so the saved default is what the next turn uses. The ref
   * follows through the render effect above rather than being cleared here:
   * callers may clear mid-selection, and an empty ref would outrun a target
   * that was just chosen.
   */
  const clearConversationTarget = useCallback(() => {
    setConversationTarget(undefined)
  }, [])

  const selectProvider = useCallback(
    (provider: Provider) => {
      const target = chatTargets.find(
        (entry) => entry.kind === provider.kind && entry.id === provider.id,
      )
      if (!target) return undefined
      return selectChatTarget(target)
    },
    [chatTargets, selectChatTarget],
  )

  return {
    llmProviders,
    selectedLlmProvider,
    selectedLlmProviderRef,
    setDefaultProvider,
    isLoadingProviders: isLoadingProviders || isLoadingAgents,
    isSettled,
    /** Whether a target missing from the list was really deleted. */
    areTargetsKnown,
    /** Whether anything at all is connected: an LLM provider or a coding agent. */
    hasAnyTarget: chatTargets.length > 0,
    agents,
    chatTargets,
    providerOptions,
    /** What a new chat runs on. */
    defaultChatTarget,
    selectedChatTarget,
    selectedChatTargetRef,
    selectedProvider,
    selectChatTarget,
    selectProvider,
    showConversationTarget,
    clearConversationTarget,
  }
}
