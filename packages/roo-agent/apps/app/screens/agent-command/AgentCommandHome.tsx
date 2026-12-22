import {
  ClipboardList,
  List,
  PanelsTopLeft,
  Plane,
  Settings,
} from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useNavigate, useOutletContext } from 'react-router'
import PandaFace from '@/assets/roo_panda_face.png'
import { NoProviderNotice } from '@/components/chat/NoProviderNotice'
import { RooBackdrop } from '@/components/layout/RooBackdrop'
import type { HomeNavigation } from '@/components/layout/SidebarLayout'
import { Feature } from '@/lib/browser/capabilities'
import { createRooAction } from '@/lib/chat-actions/types'
import { logError } from '@/lib/log-error'
import { openSidePanelWithSearch } from '@/lib/messaging/sidepanel/openSidepanelWithSearch'
import {
  browserLookStorage,
  newTabLayoutStorage,
} from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { cn } from '@/lib/utils'
import { useCapabilities } from '@/modules/browser/capabilities.hooks'
import {
  type AcpModelPreferences,
  withAcpModelPreference,
} from '@/modules/chat/acp-model-preference'
import {
  observeAcpModelPreferences,
  saveAcpModelPreference,
} from '@/modules/chat/acp-model-preference-storage'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { stagePendingHomeMessage } from '@/modules/chat/pending-home-message'
import { useChatTargetSelection } from '@/modules/chat/use-chat-target-selection'
import { ImportDataHint } from '@/screens/newtab/index/ImportDataHint'
import { useShowImportHint } from '@/screens/newtab/index/import-hint.hooks'
import { RecentSites } from '@/screens/newtab/index/RecentSites'
import { ScheduleResults } from '@/screens/newtab/index/ScheduleResults'
import {
  ConversationInput,
  type ConversationInputSendInput,
} from './ConversationInput'
import {
  findHomeSendTarget,
  resolveHomeLlmRoutingMode,
} from './home-compose.helpers'

/** One-click tasks under the composer. They run on the selected agent. */
const HOME_SUGGESTIONS = [
  {
    label: 'Summarize my open tabs',
    icon: List,
    prompt:
      'Look at my open tabs and summarize each one in a few bullet points.',
  },
  {
    label: 'Find cheap flights to NYC',
    icon: Plane,
    prompt:
      'Find the cheapest round-trip flights to New York next month and list the best three options with prices and times.',
  },
  {
    label: 'Fill this form for me',
    icon: ClipboardList,
    prompt:
      'Find the form in my most recently used tab and fill it in for me. Ask me for anything you do not know, and do not submit it.',
  },
  {
    label: 'Compare these 3 laptops',
    icon: PanelsTopLeft,
    prompt:
      'Compare the laptops in my open tabs in a table: price, CPU, RAM, battery life and weight. Then tell me which one to buy.',
  },
] as const

export const AgentCommandHome: FC = () => {
  const navigate = useNavigate()
  const openNavigation = useOutletContext<HomeNavigation | null>()
  const [compactHome] = useStoredValue(newTabLayoutStorage, true)
  const [look] = useStoredValue(browserLookStorage, 'new')
  const useV13 = look === 'new' && compactHome
  const [modelPreferences, setModelPreferences] = useState<AcpModelPreferences>(
    {},
  )
  useEffect(
    () =>
      observeAcpModelPreferences(setModelPreferences, (error) => {
        logError(error, { operation: 'read-acp-model-preferences' })
      }),
    [],
  )
  const chooseModel = (agentId: string, modelId: string | undefined) => {
    setModelPreferences((previous) =>
      withAcpModelPreference(previous, agentId, modelId),
    )
    void saveAcpModelPreference(agentId, modelId).catch((error) => {
      logError(error, { operation: 'save-acp-model-preference', agentId })
    })
  }
  const showImportHint = useShowImportHint()
  const { supports, isLoading: capabilitiesLoading } = useCapabilities()
  const supportsInlineChat = supports(Feature.NEWTAB_CHAT_SUPPORT)
  const llmRoutingMode = resolveHomeLlmRoutingMode({
    capabilitiesLoading,
    supportsInlineChat,
  })
  // Shared selection: the picker is derived from the persisted selection (kept in
  // sync with the sidebar and settings), so a third-party agent chosen here is
  // restored on load and falls back to the default LLM provider while agents load.
  const {
    chatTargets,
    providerOptions,
    selectedProvider,
    selectProvider,
    selectChatTarget,
    hasAnyTarget,
    isSettled,
  } = useChatTargetSelection()
  const waitingForLlmCapabilities =
    selectedProvider?.kind === 'llm' && llmRoutingMode === 'wait'
  const noTarget = isSettled && !hasAnyTarget
  // This composer does not run through the chat session hook, so it carries its
  // own copy of the refused-send state.
  const [sendAttemptBlocked, setSendAttemptBlocked] = useState(false)
  // Full access is the product default; the chat starts in what is picked here.
  const [accessMode, setAccessMode] = useState<ChatAccessMode>('full')
  const sendBlocked = sendAttemptBlocked && noTarget

  /** False when the send cannot go anywhere yet: the composer keeps the draft. */
  const handleSend = (input: ConversationInputSendInput): boolean => {
    if (!selectedProvider) {
      // Answer the send rather than dropping it. This used to return silently,
      // which was invisible only because a provider was always present.
      setSendAttemptBlocked(true)
      return false
    }
    const target = findHomeSendTarget({
      selectedProvider,
      chatTargets,
      llmRoutingMode,
    })
    if (!target) return false
    void dispatchSend(target, input)
    return true
  }

  const dispatchSend = async (
    target: (typeof chatTargets)[number],
    input: ConversationInputSendInput,
  ) => {
    await selectChatTarget(target)
    if (target.kind === 'llm' && llmRoutingMode === 'sidepanel') {
      const action = createRooAction({
        message: input.text,
        tabs: input.selectedTabs,
      })
      await openSidePanelWithSearch('open', {
        query: input.text,
        action,
      })
      return
    }
    const search = new URLSearchParams({ q: input.text })
    if (input.attachments.length > 0) {
      search.set(
        'handoff',
        stagePendingHomeMessage({
          text: input.text,
          attachments: input.attachments,
        }),
      )
    }
    const tabIds = input.selectedTabs
      .map((tab) => tab.id)
      .filter((id): id is number => id !== undefined)
    if (tabIds.length > 0) search.set('tabs', tabIds.join(','))
    if (accessMode !== 'full') search.set('access', accessMode)
    // A fast submit can navigate before the next route reads extension storage.
    // Seed the chat with the same profile-local choice shown in this composer.
    navigate(`/home/chat?${search.toString()}`, {
      state: { acpModelPreferences: modelPreferences },
    })
  }

  return (
    <div
      className={cn(
        'relative min-h-full',
        useV13 ? 'roo-v13-home-page' : 'px-4 py-6',
      )}
    >
      {!useV13 && <RooBackdrop />}
      <a
        href="/app.html#/settings"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Settings"
        title="Settings"
        className="roo-home-settings"
      >
        <Settings aria-hidden="true" strokeWidth={1.8} />
      </a>
      <div
        className={cn(
          'relative mx-auto flex w-full max-w-[820px] flex-col items-center pt-[max(7vh,16px)] pb-12',
          compactHome && 'roo-centered-home',
          useV13 && 'roo-v13-home',
        )}
      >
        <img
          src={PandaFace}
          alt="Roo"
          className={
            useV13
              ? 'roo-v13-hero-panda'
              : 'h-20 w-20 object-contain drop-shadow-[0_10px_24px_rgba(52,102,246,0.25)] dark:drop-shadow-none'
          }
        />
        <h1
          className={cn(
            compactHome && 'sr-only',
            'mt-3 text-center font-bold text-[clamp(2rem,4vw,2.75rem)] leading-[1.1] tracking-[-0.03em]',
          )}
        >
          What should <span className="roo-gradient-text">Roo</span> do?
        </h1>

        <div className="roo-home-prompt mt-7 w-full space-y-3">
          <ConversationInput
            variant="home"
            compactHome={compactHome}
            v13Home={useV13}
            needsProvider={noTarget}
            providerRequiredForSend={sendBlocked}
            acpModel={
              selectedProvider?.kind === 'acp' && selectedProvider.agentId
                ? {
                    agentId: selectedProvider.agentId,
                    modelId: modelPreferences[selectedProvider.agentId],
                    defaultLabel: selectedProvider.modelLabel,
                    onModelChange: (modelId) => {
                      if (selectedProvider.agentId)
                        chooseModel(selectedProvider.agentId, modelId)
                    },
                  }
                : undefined
            }
            providers={providerOptions}
            selectedProvider={selectedProvider}
            onSelectProvider={selectProvider}
            onSend={handleSend}
            accessMode={accessMode}
            onAccessModeChange={setAccessMode}
            streaming={false}
            // Stays usable with nothing connected so the task someone came to
            // write survives the trip to provider setup. Only a genuinely
            // pending load disables it.
            disabled={
              waitingForLlmCapabilities || (!selectedProvider && !noTarget)
            }
            attachmentsEnabled={selectedProvider?.kind === 'acp'}
            placeholder={
              selectedProvider || (compactHome && noTarget)
                ? 'Ask Roo anything…'
                : noTarget
                  ? 'Describe a task...'
                  : 'Loading providers...'
            }
          />
          {noTarget && !useV13 && (
            <NoProviderNotice
              blocked={sendBlocked}
              variant="inline"
              className="text-left"
            />
          )}
        </div>

        <div
          className={
            useV13
              ? 'roo-v13-home-suggestions'
              : 'mt-4 flex flex-wrap justify-center gap-2'
          }
        >
          {HOME_SUGGESTIONS.map(({ icon: Icon, label, prompt }) => (
            <button
              key={label}
              type="button"
              disabled={waitingForLlmCapabilities}
              onClick={() =>
                handleSend({
                  text: prompt,
                  attachments: [],
                  selectedTabs: [],
                })
              }
              className={
                useV13
                  ? 'roo-v13-home-suggestion'
                  : 'roo-home-suggestion roo-glass rounded-full px-4 py-2 text-[13.5px] text-foreground/80 shadow-none transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3466f6]/40 disabled:opacity-50'
              }
            >
              {useV13 && <Icon aria-hidden="true" />}
              {label}
            </button>
          ))}
        </div>

        {useV13 ? (
          <details className="roo-v13-home-activity">
            <summary>Recent sites and schedules</summary>
            {openNavigation && (
              <button
                type="button"
                className="roo-v13-activity-navigation"
                onClick={openNavigation}
              >
                Open Roo navigation
              </button>
            )}
            <div className="mt-3 flex flex-col gap-4 md:flex-row [&>*]:min-w-0">
              <RecentSites />
              <ScheduleResults />
            </div>
            {showImportHint && <ImportDataHint />}
          </details>
        ) : (
          <div className="mt-8 flex w-full flex-col gap-4 md:flex-row [&>*]:min-w-0">
            <RecentSites />
            <ScheduleResults />
          </div>
        )}

        {showImportHint && !useV13 ? (
          <div className="mt-4 w-full">
            <ImportDataHint />
          </div>
        ) : null}
      </div>
    </div>
  )
}
