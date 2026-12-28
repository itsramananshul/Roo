import { useChat } from '@ai-sdk/react'
import type { PageSnapshot } from '@roo/shared/schemas/browser-context'
import { useQueryClient } from '@tanstack/react-query'
import { DefaultChatTransport, type FileUIPart, type UIMessage } from 'ai'
import { compact } from 'es-toolkit/array'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import type { Provider } from '@/components/chat/chatComponentTypes'
import {
  conversationForTab,
  conversationPanelSelectionsStorage,
  conversationPanelViewsStorage,
  forgetConversationForTab,
  rememberConversationForTab,
} from '@/lib/browser/conversationPanelStorage'
import { isIncognitoWindow } from '@/lib/browser/incognito'
import { resolvePanelTabId } from '@/lib/browser/panelTab'
import { streamFetch } from '@/lib/browser/streamFetch'
import { type ChatAction, createRooAction } from '@/lib/chat-actions/types'
import { deletedConversationStorage } from '@/lib/conversations/deleted-conversation-storage'
import { formatConversationHistory } from '@/lib/conversations/formatConversationHistory'
import { isKnownConversation } from '@/lib/conversations/known-conversation'
import { declinedAppsStorage } from '@/lib/declined-apps/storage'
import { resolveChatProvider } from '@/lib/llm-providers/provider-runtime'
import { logError } from '@/lib/log-error'
import { readPageContexts } from '@/lib/messaging/runtime/read-page-context'
import {
  RuntimeMessageType,
  sendRuntimeMessage,
} from '@/lib/messaging/runtime/runtimeMessages'
import type { ChatRequestBrowserContext } from '@/lib/messaging/server/buildChatRequestBody'
import { searchActionsStorage } from '@/lib/search-actions/searchActionsStorage'
import { selectedTextStorage } from '@/lib/selected-text/selectedTextStorage'
import { stopAgentStorage } from '@/lib/stop-agent/stop-agent-storage'
import { selectedWorkspaceStorage } from '@/lib/workspace/workspace-storage'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import {
  fetchServerConversation,
  pinServerConversation,
  SERVER_CONVERSATIONS_QUERY_KEY,
} from '@/modules/conversations/conversations.hooks'
import { DATABASE_NOTICE_QUERY_KEYS } from '@/modules/database-notice/database-notice'
import {
  type AcpModelPreferences,
  persistAcpModelChoice,
  resolveAcpModelOverride,
  withAcpModelPreference,
} from './acp-model-preference'
import {
  observeAcpModelPreferences,
  saveAcpModelPreference,
} from './acp-model-preference-storage'
import {
  type AccessModeQuestion,
  useChatAccessMode,
} from './chat-access-mode.hooks'
import { CHAT_PLATFORM_QUERY_KEYS } from './chat-platform-queries'
import { useChatRefs } from './chat-refs.hooks'
import {
  hasLastRequest,
  lacksAnswer,
  lastRequest,
  retryStep,
  runRetryLastTurn,
  savedAnswer,
  withRetriedTurn,
} from './chat-retry'
import { decideChatSend, drainPendingSends } from './chat-send-decision'
import {
  didStreamingTurnFinish,
  getPersistableMessages,
  shouldPersistHistory,
} from './chat-session-persistence'
import {
  buildSidepanelWarmRequest,
  prepareSidepanelSendMessagesRequest,
  toProviderOption,
} from './chat-session-request'
import {
  conversationOwner,
  resolveRestoredChatTarget,
  restoreServerConversation,
} from './chat-session-restore'
import type { ChatAccessMode } from './chat-types'
import {
  buildForkHint,
  ForkUnavailableError,
  forkConversation,
  messageFiles,
  messageRawText,
  queueSendAfterOpen,
  requestMessageFocus,
  takeSendAfterOpen,
} from './conversation-branch'
import {
  askConversationRunState,
  type ConversationRunState,
  conversationReconnectUrl,
  fetchConversationRunState,
  HandedOffSends,
  handOffRefusedSend,
  isRunAlreadyActiveError,
  mustFollowRun,
  requestConversationStop,
  runToFollow,
  steerOutcome,
} from './conversation-run-client'
import { useRunningConversationRuns } from './conversation-runs.hooks'
import { useExecutionHistoryTracker } from './execution-history-tracker.hooks'
import { partsOf } from './message-parts'
import { PanelConversationAttachment } from './panel-conversation-attachment'
import { useRequestedConversation } from './requested-conversation.hooks'
import { isServerNote, resumedRequestOf } from './run-resume'
import {
  isShownInAnotherView,
  markConversationShown,
} from './shown-conversations'
import type { ChatTargetRef } from './sidepanel-chat-targets'
import {
  GOAL_RESUME_MESSAGE,
  type LocalSteer,
  reviseLocalSteers,
} from './steer-display'
import type { PendingSteer } from './steer-queue.hooks'
import { stripImageToolOutputs } from './tool-output-strip'
import { useUnansweredTurn } from './unanswered-turn.hooks'

const getLastMessageText = (messages: UIMessage[]) => {
  const lastMessage = messages[messages.length - 1]
  if (!lastMessage) return ''
  return partsOf(lastMessage)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

/** The message a turn sends. On Try again a note may follow it. */
const requestToSend = (messages: UIMessage[]) => {
  const request = lastRequest(messages)
  const shown = messages.find((message) => message.id === request?.id)
  return {
    id: request?.id,
    text: request?.text ?? '',
    shown,
    // The filename travels so the server can name the file in the prompt and
    // recognize formats browsers leave untyped (.md, .csv).
    attachments: (shown ? messageFiles(shown) : []).map((file) => ({
      mediaType: file.mediaType,
      data: file.url,
      name: file.filename,
    })),
  }
}

/** What this client sent in one message, and the tabs it attached to it. */
interface SentAction {
  text: string
  action?: ChatAction
}

/**
 * The tabs attached to a message. A message this client did not name came
 * back in the server's transcript under the server's id, so there the latest
 * one sent with the same text answers.
 */
const sentActionOf = (
  sent: ReadonlyMap<string, SentAction>,
  message: UIMessage,
): ChatAction | undefined => {
  const own = sent.get(message.id)
  if (own) return own.action
  const text = getLastMessageText([message])
  return [...sent.values()].findLast((each) => each.text === text)?.action
}

export type ChatOrigin = 'sidepanel' | 'newtab'

export interface ConversationGoalView {
  text: string
  /** `paused`: the user stopped the run; it waits for Resume or Clear. */
  status: 'active' | 'paused' | 'complete' | 'blocked'
  message?: string
}

export interface ChatSessionOptions {
  origin?: ChatOrigin
  /** When false, messages are queued until integrations finish syncing. */
  isIntegrationsSynced?: boolean
  /** Access mode a new conversation starts in, e.g. as picked on /home. */
  initialAccessMode?: ChatAccessMode
  /** Called when the user sends a message again from a failure notice. */
  onRetriedSend?: () => void
}

/** How long Try again waits to hear what became of the message. */
const RETRY_CHECK_MS = 3_000

/** How long a send waits for the remembered chat lookup before using this chat. */
const REMEMBERED_CHAT_WAIT_MS = 1_000

const NEWTAB_SYSTEM_PROMPT = `IMPORTANT: The user is chatting from the New Tab page. When performing browser actions, ALWAYS open content in a NEW TAB rather than navigating the current tab. The user's new tab page should remain accessible.`

const getUserSystemPrompt = (
  origin: ChatOrigin | undefined,
  personalization: string,
) =>
  origin === 'newtab'
    ? [personalization, NEWTAB_SYSTEM_PROMPT].filter(Boolean).join('\n\n')
    : personalization

const buildRequestBrowserContext = ({
  activeTab,
  action,
  enabledMcpServers,
  customMcpServers,
  pageContexts,
}: {
  activeTab?: chrome.tabs.Tab
  action?: ChatAction
  enabledMcpServers: Array<string | undefined>
  customMcpServers: {
    name: string
    url?: string
  }[]
  pageContexts?: Map<number, PageSnapshot>
}): ChatRequestBrowserContext | undefined => {
  const browserContext: ChatRequestBrowserContext = {}

  const pageOf = (tabId?: number) =>
    tabId !== undefined ? pageContexts?.get(tabId) : undefined

  if (activeTab) {
    browserContext.windowId = activeTab.windowId
    browserContext.activeTab = {
      id: activeTab.id,
      url: activeTab.url,
      title: activeTab.title,
      page: pageOf(activeTab.id),
    }
  }

  if (action?.tabs?.length) {
    browserContext.selectedTabs = action.tabs.map((tab) => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      page: pageOf(tab.id),
    }))
  }

  const managedMcpServers = compact(enabledMcpServers)
  if (managedMcpServers.length) {
    browserContext.enabledMcpServers = managedMcpServers
  }

  if (customMcpServers.length) {
    browserContext.customMcpServers = customMcpServers
  }

  return Object.keys(browserContext).length ? browserContext : undefined
}

/** The tabs one turn carries page content for: active plus @-mentioned. */
const readRequestPageContexts = (
  activeTab: chrome.tabs.Tab | undefined,
  action: ChatAction | undefined,
) =>
  readPageContexts([...(activeTab ? [activeTab] : []), ...(action?.tabs ?? [])])

export const useChatSession = (options?: ChatSessionOptions) => {
  const {
    selectedLlmProviderRef,
    selectedChatTargetRef,
    enabledMcpServersRef,
    enabledCustomServersRef,
    personalizationRef,
    chatTargets,
    defaultChatTarget,
    selectedChatTarget,
    selectChatTarget,
    showConversationTarget,
    clearConversationTarget,
    isLoadingProviders,
    hasAnyTarget,
    isSettled,
    areTargetsKnown,
  } = useChatRefs()
  const queryClient = useQueryClient()

  // Incognito chats are never written to history or the cloud (#1189). Resolved
  // from the hosting window on mount (chrome.extension.inIncognitoContext is
  // false for a side panel in spanning mode). This settles long before any turn
  // ends, so the turn-end save always sees the correct value.
  const [isIncognitoPanel, setIsIncognitoPanel] = useState(false)
  useEffect(() => {
    let cancelled = false
    isIncognitoWindow().then((incognito) => {
      if (!cancelled) setIsIncognitoPanel(incognito)
    })
    return () => {
      cancelled = true
    }
  }, [])
  const [conversationId, setConversationId] = useState(crypto.randomUUID())
  const [viewId] = useState(() => crypto.randomUUID())
  useEffect(
    () => markConversationShown(conversationId, viewId),
    [conversationId, viewId],
  )
  // An incognito chat opened here from its question stays unsaved.
  const [incognitoConversationId, setIncognitoConversationId] =
    useState<string>()
  const isIncognito =
    isIncognitoPanel || conversationId === incognitoConversationId
  const persistHistory = shouldPersistHistory(isIncognito)

  const {
    baseUrl: agentServerUrl,
    isLoading: isLoadingAgentUrl,
    error: agentUrlError,
  } = useAgentServerUrl()

  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const setSearchParamsRef = useRef(setSearchParams)
  setSearchParamsRef.current = setSearchParams
  const conversationIdParam = searchParams.get('conversationId')
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const [restoredConversationId, setRestoredConversationId] = useState<
    string | null
  >(null)
  const isRestoringConversation =
    !!conversationIdParam && restoredConversationId !== conversationIdParam
  /**
   * The conversation this view is reopening, read synchronously so a send can
   * be held for it, or for the new chat chosen meanwhile, before the next
   * render updates the state above.
   */
  const restoringConversationIdRef = useRef<string | undefined>(undefined)
  restoringConversationIdRef.current =
    isRestoringConversation && !restoreError
      ? (conversationIdParam ?? undefined)
      : undefined

  // Read via a ref because the transport closure below is created only once.
  const persistRef = useRef(persistHistory)
  useEffect(() => {
    persistRef.current = persistHistory
  }, [persistHistory])

  const agentUrlRef = useRef(agentServerUrl)

  useEffect(() => {
    agentUrlRef.current = agentServerUrl
  }, [agentServerUrl])

  // Read through a ref because the search-action watcher below installs once
  // and would otherwise keep the value from first render, when nothing has
  // loaded yet and every send would look unsendable.
  const hasAnyTargetRef = useRef(hasAnyTarget)
  const isSettledRef = useRef(isSettled)

  useEffect(() => {
    hasAnyTargetRef.current = hasAnyTarget
  }, [hasAnyTarget])

  useEffect(() => {
    isSettledRef.current = isSettled
  }, [isSettled])

  const [sendAttemptBlocked, setSendAttemptBlocked] = useState(false)
  // Derived rather than cleared in an effect: connecting a provider makes this
  // false on the next render on its own.
  const sendBlocked = sendAttemptBlocked && !hasAnyTarget

  const canSend =
    !isLoadingAgentUrl &&
    !agentUrlError &&
    !!agentServerUrl &&
    !isRestoringConversation &&
    !restoreError

  const providers: Provider[] = chatTargets.map(toProviderOption)

  // Personal memory is on by default and can be switched off for this
  // conversation. Incognito turns ignore it: the server never learns from a
  // turn it does not persist.
  const [memoryEnabled, setMemoryEnabled] = useState(true)
  // The model pinned on this conversation. Undefined follows the user's sticky
  // choice for the agent, then the agent's configured default (see
  // acp-model-preference.ts); neither override rewrites the agent's settings.
  const [conversationAcpModelId, setAcpModelId] = useState<string | undefined>(
    undefined,
  )
  const [acpModelPreferences, setAcpModelPreferences] =
    useState<AcpModelPreferences>({})
  useEffect(
    () =>
      observeAcpModelPreferences(setAcpModelPreferences, (error) => {
        logError(error, { operation: 'read-acp-model-preferences' })
      }),
    [],
  )
  const acpModelId = resolveAcpModelOverride(
    conversationAcpModelId,
    acpModelPreferences,
    selectedChatTarget?.kind === 'acp' ? selectedChatTarget.agentId : undefined,
  )
  // The tabs attached to each message sent from here, by message id. Text is
  // no key: the same words sent again without tabs are another message.
  const [sentActions, setSentActions] = useState<
    ReadonlyMap<string, SentAction>
  >(new Map())
  // Who the shown conversation belongs to: the agent or model that answered
  // last. It can be gone while the conversation stays.
  const [owner, setOwner] = useState<
    { conversationId: string; target: ChatTargetRef } | undefined
  >(undefined)
  const [goal, setGoalView] = useState<ConversationGoalView | null>(null)
  // Messages this panel sent to the live run. Rendered above the composer,
  // never inserted into useChat's list mid-stream (see steer-display.ts).
  const [pendingSteers, setPendingSteersState] = useState<LocalSteer[]>([])
  const pendingSteersRef = useRef<LocalSteer[]>([])
  const setPendingSteers = (
    update: (previous: LocalSteer[]) => LocalSteer[],
  ) => {
    pendingSteersRef.current = update(pendingSteersRef.current)
    setPendingSteersState(pendingSteersRef.current)
  }
  // The agent of a run this panel joined through its tab, until the agents
  // have loaded and it can be shown (see the effect that takes it).
  const [joinedRun, setJoinedRun] = useState<{
    conversationId: string
    target: NonNullable<ConversationRunState['target']>
  }>()
  // Conversations this panel sent a message to while the agent worked, or
  // tried one again in, until their transcript with it was loaded. Outlives a
  // visit to another chat.
  const steeredConversationsRef = useRef(new Set<string>())
  const conversationIdRef = useRef(conversationId)
  /** The conversations this view started, as opposed to opened. */
  const startedHereRef = useRef(new Set<string>([conversationId]))
  const optionsRef = useRef(options)
  const panelTabRef = useRef<Promise<number | undefined> | undefined>(undefined)
  const attachmentRef = useRef<PanelConversationAttachment | undefined>(
    undefined,
  )
  const localStreamConversationRef = useRef<string | undefined>(undefined)
  const localStreamRunRef = useRef<string | undefined>(undefined)
  const streamRequestRef = useRef<Promise<void> | undefined>(undefined)
  const viewTransitionRef = useRef<Promise<void>>(Promise.resolve())
  /**
   * Bumped whenever this view switches to another conversation (a history
   * pick, a new conversation, routing attaching a run to a blank panel). A
   * live-run lookup started before a switch must not resume its stream into
   * the conversation shown after it.
   */
  const viewGenerationRef = useRef(0)
  /** The conversation the user is opening, until its history has loaded. */
  const openingConversationRef = useRef<string | undefined>(undefined)
  /** Conversations deleted while another one loads. */
  const deletedWhileOpeningRef = useRef<Set<string>>(new Set())
  /** The run this view resumed and is following, as `conversation:run`. */
  const followedRunRef = useRef<string | undefined>(undefined)
  const owningTab = () => {
    panelTabRef.current ??= resolvePanelTabId()
    return panelTabRef.current
  }
  /** The tab the user writes in: the panel's own, else the one in front. */
  const sendingTab = async () => {
    const tabId =
      optionsRef.current?.origin === 'newtab' ? undefined : await owningTab()
    if (tabId !== undefined) return chrome.tabs.get(tabId)
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return tab
  }
  /** Set once this panel acted on its chat, so a stored one no longer loads. */
  const selectionTouchedRef = useRef(false)
  /**
   * Whether the first lookup of the tab's remembered chat is still running.
   * A send made before it answers waits for that answer (or a short limit), so
   * it lands in the remembered chat instead of a new one.
   */
  const rememberedChatLookupRef = useRef<{
    pending: boolean
    closed: boolean
    storedId?: string
    timer?: ReturnType<typeof setTimeout>
  }>({
    pending: options?.origin !== 'newtab' && !conversationIdParam,
    closed: false,
  })
  const [isLookingUpRememberedChat, setIsLookingUpRememberedChat] = useState(
    rememberedChatLookupRef.current.pending,
  )
  const closeRememberedChatLookup = useCallback(() => {
    const lookup = rememberedChatLookupRef.current
    lookup.closed = true
    if (!lookup.pending) return
    lookup.pending = false
    if (lookup.timer !== undefined) {
      clearTimeout(lookup.timer)
      lookup.timer = undefined
    }
    setIsLookingUpRememberedChat(false)
  }, [])
  const rememberConversation = useCallback((id: string) => {
    if (optionsRef.current?.origin === 'newtab') return
    selectionTouchedRef.current = true
    panelTabRef.current ??= resolvePanelTabId()
    void panelTabRef.current
      .then((tabId) => rememberConversationForTab(tabId, id))
      .catch((error) =>
        logError(error, { operation: 'remember-panel-conversation' }),
      )
  }, [])
  const forgetConversation = useCallback((id: string) => {
    if (optionsRef.current?.origin === 'newtab') return
    selectionTouchedRef.current = true
    panelTabRef.current ??= resolvePanelTabId()
    void panelTabRef.current
      .then((tabId) => {
        if (tabId !== undefined)
          void sendRuntimeMessage(RuntimeMessageType.leavePanelChat, {
            tabId,
            conversationId: id,
          }).catch(() => undefined)
        return forgetConversationForTab(tabId, id)
      })
      .catch((error) =>
        logError(error, { operation: 'forget-panel-conversation' }),
      )
  }, [])

  useEffect(() => {
    optionsRef.current = options
  }, [options])

  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])

  const {
    startTask: startExecutionTask,
    syncFromMessages: syncExecutionHistory,
    finishTask: finishExecutionTask,
  } = useExecutionHistoryTracker({ enabled: persistHistory })

  const memoryEnabledRef = useRef(memoryEnabled)
  const acpModelIdRef = useRef<string | undefined>(acpModelId)
  const sentActionsRef = useRef(sentActions)
  const workingDirRef = useRef<string | undefined>(undefined)
  const selectionMapRef = useRef<
    Record<
      string,
      {
        text: string
        url: string
        title: string
        timestamp?: number
        truncated?: boolean
        totalLength?: number
      }
    >
  >({})
  const pendingSelectionRef = useRef<{
    tabKey: string
    text: string
    timestamp?: number
  } | null>(null)
  const messagesRef = useRef<UIMessage[]>([])
  // Every chat has its own mode, which the server keeps and can change while
  // a run is going.
  const {
    accessMode,
    setAccessMode,
    askAccessMode,
    accessModeForSend,
    rememberServerMode,
    onSendSettled,
  } = useChatAccessMode({
    conversationId,
    conversationIdRef,
    startedHereRef,
    initialAccessMode: options?.initialAccessMode,
  })
  const accessModeForSendRef = useRef(accessModeForSend)
  accessModeForSendRef.current = accessModeForSend
  /** Asked by Try again while it looks for the message, for its own send. */
  const retryAccessModeRef = useRef<AccessModeQuestion>(undefined)

  useEffect(() => {
    const toRef = (
      map: Record<
        string,
        {
          text: string
          pageUrl: string
          pageTitle: string
          timestamp?: number
          truncated?: boolean
          totalLength?: number
        }
      >,
    ) => {
      const result: Record<
        string,
        {
          text: string
          url: string
          title: string
          timestamp?: number
          truncated?: boolean
          totalLength?: number
        }
      > = {}
      for (const [k, v] of Object.entries(map)) {
        result[k] = {
          text: v.text,
          url: v.pageUrl,
          title: v.pageTitle,
          timestamp: v.timestamp,
          truncated: v.truncated,
          totalLength: v.totalLength,
        }
      }
      return result
    }
    selectedTextStorage.getValue().then((map) => {
      selectionMapRef.current = toRef(map)
    })
    const unwatchText = selectedTextStorage.watch((map) => {
      selectionMapRef.current = toRef(map)
    })
    return () => unwatchText()
  }, [])

  useEffect(() => {
    selectedWorkspaceStorage.getValue().then((folder) => {
      workingDirRef.current = folder?.path
    })

    const unwatch = selectedWorkspaceStorage.watch((folder) => {
      workingDirRef.current = folder?.path
    })
    return () => unwatch()
  }, [])

  useEffect(() => {
    sentActionsRef.current = sentActions
  }, [sentActions])

  useEffect(() => {
    memoryEnabledRef.current = memoryEnabled
  }, [memoryEnabled])

  useEffect(() => {
    acpModelIdRef.current = acpModelId
  }, [acpModelId])

  // Start the ACP process for a fresh conversation while the user is still
  // composing. Without this, the first message pays the CLI cold start; the
  // turn then finds the warmed session and reuses it. Restored conversations
  // are left alone because their agent is pinned by their own history.
  const warmedConversationRef = useRef<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: refs and the tab resolver are read at fire time; the key already covers every input that changes the warmed session
  useEffect(() => {
    if (!agentServerUrl || isRestoringConversation || conversationIdParam)
      return
    if (selectedChatTarget?.kind !== 'acp') return
    if (messagesRef.current.length > 0) return
    const target = selectedChatTarget
    const key = [
      conversationId,
      target.agentId,
      acpModelId ?? '',
      accessMode,
    ].join(':')
    if (warmedConversationRef.current === key) return

    // Let a picker pass or a conversation reset settle before spawning.
    const timer = setTimeout(() => {
      warmedConversationRef.current = key
      void (async () => {
        const tabId =
          optionsRef.current?.origin === 'newtab'
            ? undefined
            : await owningTab()
        const activeTab =
          tabId !== undefined
            ? await chrome.tabs.get(tabId).catch(() => undefined)
            : (
                await chrome.tabs.query({ active: true, currentWindow: true })
              )[0]
        const request = buildSidepanelWarmRequest({
          agentServerUrl,
          conversationId,
          target,
          accessMode,
          browserContext: buildRequestBrowserContext({
            activeTab,
            enabledMcpServers: enabledMcpServersRef.current,
            customMcpServers: enabledCustomServersRef.current,
          }),
          persist: persistRef.current,
          acpModelIdOverride: acpModelId,
        })
        if (!request) return
        await fetch(request.api, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request.body),
        })
      })().catch(() => {
        // Best-effort: a failed warm only means the next send cold starts.
      })
    }, 400)
    return () => clearTimeout(timer)
  }, [
    agentServerUrl,
    isRestoringConversation,
    conversationIdParam,
    conversationId,
    selectedChatTarget,
    acpModelId,
    accessMode,
  ])

  const selectedProvider = selectedChatTarget
    ? toProviderOption(selectedChatTarget)
    : providers[0]

  /**
   * Runs when this panel's view of a run ends: re-reads the goal (it may have
   * completed, or been paused by Stop) and, if this panel sent messages to the
   * run, replaces the streamed transcript with the server's, which has them
   * where the agent received them (or marked as never delivered).
   */
  const settleRunViewRef = useRef<() => Promise<void>>(async () => {})
  const steerMessageRef = useRef<
    (params: {
      text: string
      now?: boolean
      conversation?: string
      tab?: Promise<chrome.tabs.Tab | undefined>
    }) => boolean
  >(() => false)
  const handedOffSendsRef = useRef(new HandedOffSends())
  const retryingRef = useRef(false)
  const retryStoppedRef = useRef(false)
  /** The chat in which Try again is finding out what became of the message. */
  const [checkingRetryOf, setCheckingRetryOf] = useState<string>()
  /** The chat whose last turn was stopped here. */
  const [stoppedChat, setStoppedChat] = useState<string>()
  /** Whether the shown error is a lost connection, not a refusal or failure. */
  const lostConnectionRef = useRef(false)
  const attachLiveRunRef = useRef<
    (id: string, isCancelled: () => boolean) => Promise<void>
  >(async () => {})
  const transportRef = useRef<DefaultChatTransport<UIMessage> | null>(null)
  if (!transportRef.current) {
    transportRef.current = new DefaultChatTransport<UIMessage>({
      fetch: streamFetch,
      prepareReconnectToStreamRequest: async ({ body }) => {
        const serverUrl = await resolveAgentServerUrl()
        return {
          api: conversationReconnectUrl(
            serverUrl,
            typeof body?.conversationId === 'string'
              ? body.conversationId
              : conversationIdRef.current,
            typeof body?.runId === 'string' ? body.runId : undefined,
            typeof body?.replayFrom === 'number' ? body.replayFrom : undefined,
          ),
        }
      },
      prepareSendMessagesRequest: async ({ messages, trigger }) => {
        const target = selectedChatTargetRef.current
        // The first turn pins the chat to the AI it ran on, so picking another
        // AI for new chats elsewhere does not switch this chat's target.
        if (target) showConversationTarget(target)
        // No fabricated fallback. Sending a provider the user never configured
        // would run the turn on credentials they did not choose; sending
        // nothing lets the server resolve its own selection, or say there is
        // none.
        const fallbackProvider =
          resolveChatProvider(
            selectedLlmProviderRef.current
              ? [selectedLlmProviderRef.current]
              : [],
          ) ?? undefined
        // A contextual panel sends from its owning tab even if another tab
        // becomes active while provider/server preparation is awaiting I/O.
        const tabId =
          optionsRef.current?.origin === 'newtab'
            ? undefined
            : await owningTab()
        const request = requestToSend(messages)
        const capturedNewtabTab =
          optionsRef.current?.origin === 'newtab' && request.id
            ? newtabActiveTabsRef.current.get(request.id)
            : undefined
        if (request.id) newtabActiveTabsRef.current.delete(request.id)
        const activeTab =
          tabId !== undefined
            ? await chrome.tabs.get(tabId)
            : capturedNewtabTab
              ? await capturedNewtabTab
              : (
                  await chrome.tabs.query({
                    active: true,
                    currentWindow: true,
                  })
                )[0]
        const activeTabSelection = activeTab?.id
          ? (selectionMapRef.current[String(activeTab.id)] ?? null)
          : null
        const enabledMcpServers = enabledMcpServersRef.current
        const customMcpServers = enabledCustomServersRef.current
        const action =
          request.shown && sentActionOf(sentActionsRef.current, request.shown)
        // Page awareness is fetched here, at send time, so the turn carries the
        // page as it is now: the active tab always, plus every @-mentioned tab.
        const pageContexts = await readRequestPageContexts(activeTab, action)
        const requestBrowserContext = buildRequestBrowserContext({
          activeTab,
          action,
          enabledMcpServers,
          customMcpServers,
          pageContexts,
        })

        const declinedApps = await declinedAppsStorage.getValue()
        const persist = persistRef.current
        // On Try again the server looks for the message in what came before.
        const retry = trigger === 'regenerate-message'
        const previousMessages = messagesRef.current.filter(
          (message, index, all) =>
            retry
              ? index < all.length - 1 || !isServerNote(message)
              : message.id !== request.id,
        )
        // When the server persists, it owns history and loads it itself, so
        // the client stops replaying it. Only an unpersisted conversation has
        // to ship its own projection.
        const history =
          !persist && previousMessages.length > 0
            ? formatConversationHistory(previousMessages)
            : undefined
        const previousConversation = history?.length ? history : undefined

        const userSystemPrompt = getUserSystemPrompt(
          optionsRef.current?.origin,
          personalizationRef.current,
        )
        const requestConversationId = conversationIdRef.current
        if (tabId !== undefined) {
          selectionTouchedRef.current = true
          await rememberConversationForTab(tabId, requestConversationId).catch(
            (error) =>
              logError(error, { operation: 'remember-panel-conversation' }),
          )
        }
        const commonRequest = {
          conversationId: requestConversationId,
          accessMode: await accessModeForSendRef.current(
            requestConversationId,
            trigger === 'regenerate-message'
              ? retryAccessModeRef.current
              : undefined,
          ),
          memoryEnabled: memoryEnabledRef.current,
          browserContext: requestBrowserContext,
          userSystemPrompt,
          userWorkingDir: workingDirRef.current,
          previousConversation,
          persist,
          // Without this the server keeps the failed message and adds it again.
          retry: retry || undefined,
          messageId: request.id,
          declinedApps,
          attachments: request.attachments,
        }

        const message = request.text

        const result = await prepareSidepanelSendMessagesRequest({
          resolveAgentServerUrl,
          target,
          fallbackProvider,
          message,
          acpModelIdOverride: acpModelIdRef.current,
          ...commonRequest,
          selectedText: activeTabSelection?.text,
          selectedTextTruncated: activeTabSelection?.truncated,
          selectedTextTotalLength: activeTabSelection?.totalLength,
          selectedTextSource: activeTabSelection
            ? {
                url: activeTabSelection.url,
                title: activeTabSelection.title,
              }
            : undefined,
        })

        // Whoever answers now is the one the conversation goes on with.
        if (target) {
          setOwner({
            conversationId: commonRequest.conversationId,
            target: { kind: target.kind, id: target.id },
          })
        }

        // Track which exact selection was sent so we clear only that one.
        pendingSelectionRef.current =
          activeTabSelection && activeTab?.id
            ? {
                tabKey: String(activeTab.id),
                text: activeTabSelection.text,
                timestamp: activeTabSelection.timestamp,
              }
            : null

        return result
      },
    })
  }

  const chatTransport = transportRef.current

  const {
    messages,
    sendMessage: baseSendMessage,
    setMessages,
    status,
    stop: detachStream,
    resumeStream,
    error: chatError,
    clearError,
    regenerate,
  } = useChat({
    transport: chatTransport,
    onError: (error) => {
      if (isRunAlreadyActiveError(error)) {
        // The run is still going though this panel showed it idle. Hand the
        // message to that run as a steer and follow the run again, instead
        // of leaving it as a failed send the agent never sees.
        const conversation = conversationIdRef.current
        // On Try again a note may follow the message.
        const { id: messageId, text } = lastRequest(messagesRef.current) ?? {}
        // On Try again, the run that kept going may be the one this message
        // started.
        const retrying = retryingRef.current
        let hasMessage = false
        const handoff = handOffRefusedSend({
          isRunLive: async () => {
            const state = await fetchConversationRunState(
              agentUrlRef.current ?? (await resolveAgentServerUrl()),
              conversation,
            )
            hasMessage =
              retrying && hasLastRequest(messagesRef.current, state.messages)
            return state.status === 'running'
          },
          isStillShown: () => conversationIdRef.current === conversation,
          steer: () => {
            if (text && !hasMessage) steerMessageRef.current({ text })
          },
          follow: () =>
            void attachLiveRunRef.current(
              conversation,
              () => conversationIdRef.current !== conversation,
            ),
        })
        // A Retry pressed meanwhile waits on this handoff instead of
        // sending the message again.
        if (messageId)
          handedOffSendsRef.current.track(conversation, messageId, handoff)
        return
      }
      lostConnectionRef.current = error instanceof TypeError
      // A failed local POST belongs to the user's Retry action. Only mirrored
      // stream failures should rehydrate; replaying an older run here would
      // erase the failed prompt and hide the provider error in the source panel.
      if (!localStreamConversationRef.current) attachmentRef.current?.retry()
    },
    onFinish: async ({ message, isAbort, isError }) => {
      await finishExecutionTask({
        responseText: getLastMessageText([message]),
        isAbort,
        isError,
      })
      // A stop settles after the server confirms it (see `stop`).
      if (!isAbort) void settleRunViewRef.current()
    },
  })

  const statusRef = useRef(status)
  statusRef.current = status
  useEffect(() => {
    if (status === 'submitted') setStoppedChat(undefined)
    else onSendSettled()
  }, [status, onSendSettled])

  const detachView = useCallback(async () => {
    followedRunRef.current = undefined
    await detachStream()
    // SDK stop signals cancellation immediately; await the request's unwind
    // before installing another transcript so old onFinish work cannot mutate it.
    await streamRequestRef.current?.catch(() => undefined)
  }, [detachStream])

  useEffect(() => {
    if (options?.origin !== 'newtab') return
    // Leaving a routed chat detaches its view; the server still owns the run.
    return () => {
      void detachView()
    }
  }, [detachView, options?.origin])

  const stop = useCallback(async () => {
    // First detach this view so the UI responds immediately, then cancel the
    // server-owned run explicitly. Aborting the fetch alone is intentionally
    // no longer a lifecycle signal.
    const stoppedConversationId = conversationIdRef.current
    retryStoppedRef.current = true
    setCheckingRetryOf(undefined)
    const detaching = detachView()
    let stopped = false
    try {
      const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
      stopped = await requestConversationStop(serverUrl, stoppedConversationId)
    } catch {
      stopped = false
    } finally {
      await detaching
    }
    if (!stopped) {
      // The view is detached but the run may still be going: say so, and
      // show it again instead of leaving an idle panel over a working agent.
      logError(new Error('Conversation stop failed'), {
        conversationId: stoppedConversationId,
        operation: 'stop-server-conversation',
      })
      toast.error('Couldn’t stop the agent. It may still be running.')
      void attachLiveRunRef.current(
        stoppedConversationId,
        () => conversationIdRef.current !== stoppedConversationId,
      )
      return
    }
    setStoppedChat(stoppedConversationId)
    // The server has kept any undelivered message and paused the goal by now.
    void settleRunViewRef.current()
  }, [detachView])

  useEffect(() => {
    if (optionsRef.current?.origin === 'newtab') return
    let cancelled = false
    let tabId: number | undefined
    let latestViews:
      | Awaited<ReturnType<typeof conversationPanelViewsStorage.getValue>>
      | undefined
    const attachment = new PanelConversationAttachment({
      load: async (id, signal) =>
        fetchConversationRunState(
          agentUrlRef.current ?? (await resolveAgentServerUrl()),
          id,
          fetch,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        ),
      // Routing only follows the conversation this panel shows, or fills a
      // blank panel. It never takes a panel away from the conversation the
      // user has in it, whatever run (phone, follow-up, resume) is routed.
      mayShow: (id) =>
        openingConversationRef.current === undefined &&
        (id === conversationIdRef.current ||
          (messagesRef.current.length === 0 &&
            localStreamConversationRef.current === undefined)),
      ownsLocalStream: (id, runId) => {
        if (localStreamConversationRef.current !== id) return false
        localStreamRunRef.current ??= runId
        return localStreamRunRef.current === runId
      },
      attach: async (state, isCurrent) => {
        await detachView()
        if (!isCurrent()) return
        const id = state.conversationId as ReturnType<typeof crypto.randomUUID>
        if (id !== conversationIdRef.current) {
          viewGenerationRef.current += 1
          clearError()
        }
        conversationIdRef.current = id
        messagesRef.current = state.messages
        setConversationId(id)
        setMessages(state.messages)
        rememberConversation(id)
        setJoinedRun(
          state.target && { conversationId: id, target: state.target },
        )
        // The server transcript already holds whatever this panel steered.
        pendingSteersRef.current = []
        setPendingSteersState([])
        // Picking the restored conversation from history again must reload
        // it, not be skipped as already restored.
        setRestoredConversationId(null)
        setSearchParamsRef.current({}, { replace: true })
        if (state.status === 'running') {
          followedRunRef.current = `${id}:${state.runId}`
          streamRequestRef.current = resumeStream({
            body: {
              conversationId: state.conversationId,
              runId: state.runId,
              replayFrom: state.replayFrom,
            },
          })
        }
      },
      clear: (id) => {
        if (conversationIdRef.current !== id) return
        const nextId = crypto.randomUUID()
        viewGenerationRef.current += 1
        startedHereRef.current.add(nextId)
        conversationIdRef.current = nextId
        viewTransitionRef.current = detachView().then(() => {
          if (conversationIdRef.current !== nextId) return
          messagesRef.current = []
          setMessages([])
          setConversationId(nextId)
          clearError()
          pendingSteersRef.current = []
          setPendingSteersState([])
          // The next chat is a new one: it runs on the agent for new chats.
          clearConversationTarget()
          setAcpModelId(undefined)
        })
        forgetConversation(id)
      },
      stillExists: async (id, signal) => {
        const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
        const response = await fetch(
          `${serverUrl}/chat/${encodeURIComponent(id)}/state`,
          { cache: 'no-store', signal },
        )
        if (response.ok) {
          // A run without routing (resumed after a restart): follow it here.
          void attachLiveRunRef.current(
            id,
            () => conversationIdRef.current !== id,
          )
          return true
        }
        if (response.status !== 404) {
          throw new Error(`Conversation state failed (${response.status})`)
        }
        return (await fetchServerConversation(id)) !== null
      },
      reportError: (error) =>
        logError(error, { operation: 'attach-panel-conversation' }),
    })
    attachmentRef.current = attachment
    const unwatch = conversationPanelViewsStorage.watch((views) => {
      latestViews = views
      if (tabId !== undefined)
        attachment.update(conversationForTab(views, tabId))
    })
    void (async () => {
      panelTabRef.current ??= resolvePanelTabId()
      tabId = await panelTabRef.current
      const views = await conversationPanelViewsStorage.getValue()
      if (!cancelled)
        attachment.update(conversationForTab(latestViews ?? views, tabId))
    })().catch((error) => logError(error))
    return () => {
      cancelled = true
      attachment.dispose()
      if (attachmentRef.current === attachment)
        attachmentRef.current = undefined
      unwatch()
      void detachView()
    }
  }, [
    clearConversationTarget,
    clearError,
    detachView,
    resumeStream,
    setMessages,
    rememberConversation,
    forgetConversation,
  ])

  // Two cleanups once a turn is no longer streaming: drop messages with
  // empty parts (interrupted responses trip AI SDK validation on the next
  // send), and strip retained base64 image tool outputs from older turns.
  // Nothing renders those screenshots, but the AI SDK keeps every message
  // resident, so they accumulate until the renderer OOMs (#1972). The latest
  // message stays intact so the just-finished turn is untouched.
  useEffect(() => {
    if (status === 'streaming') return
    const nonEmpty = messages.some((m) => !m.parts?.length)
      ? messages.filter((m) => m.parts?.length > 0)
      : messages
    const cleaned = stripImageToolOutputs(nonEmpty, { keepLastMessage: true })
    if (cleaned !== messages) setMessages(cleaned)
  }, [messages, status, setMessages])

  /**
   * Shows a conversation's in-flight run and follows its stream, when it has
   * one. Best effort: without a live run the saved history is already shown.
   */
  const attachLiveRun = async (id: string, isCancelled: () => boolean) => {
    const generation = viewGenerationRef.current
    let state: Awaited<ReturnType<typeof fetchConversationRunState>>
    try {
      const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
      state = await fetchConversationRunState(serverUrl, id)
    } catch {
      // 404: nothing is running for this conversation.
      return
    }
    if (
      state.status !== 'running' ||
      isCancelled() ||
      conversationIdRef.current !== id ||
      viewGenerationRef.current !== generation ||
      (openingConversationRef.current !== undefined &&
        openingConversationRef.current !== id) ||
      // This view's own POST is that run's stream already.
      localStreamConversationRef.current === id
    ) {
      return
    }
    const runKey = `${id}:${state.runId}`
    if (
      followedRunRef.current === runKey &&
      (statusRef.current === 'streaming' || statusRef.current === 'submitted')
    ) {
      return
    }
    followedRunRef.current = runKey
    messagesRef.current = state.messages
    setMessages(state.messages)
    streamRequestRef.current = resumeStream({
      body: {
        conversationId: id,
        runId: state.runId,
        replayFrom: state.replayFrom,
      },
    })
  }
  attachLiveRunRef.current = attachLiveRun

  // A run of the shown conversation can start where this view does not see
  // it: from the phone, another tab, or a follow-up of a turn this view did
  // not stream. An idle view picks it up and shows it live, so a send while
  // it works becomes a steer instead of a refused turn.
  // The background broker learns run starts from the server's panel stream,
  // so this costs no request until one actually starts.
  const isIdle = status === 'ready' || status === 'error'
  const runningConversations = useRunningConversationRuns()
  useEffect(() => {
    const runId = runToFollow(runningConversations, {
      conversationId,
      idle: isIdle,
      restoring: isRestoringConversation,
      followedRun: followedRunRef.current,
    })
    if (!runId) return
    void attachLiveRunRef.current(
      conversationId,
      () => conversationIdRef.current !== conversationId,
    )
  }, [runningConversations, conversationId, isIdle, isRestoringConversation])

  // A panel that comes back to its tab's conversation keeps talking to the
  // agent that conversation runs on, whatever new chats use by now.
  useEffect(() => {
    if (!joinedRun || isLoadingProviders) return
    setJoinedRun(undefined)
    // The user may have left that conversation while the agents loaded.
    if (joinedRun.conversationId !== conversationIdRef.current) return
    const conversation = {
      id: joinedRun.conversationId,
      messages: [],
      targetType: joinedRun.target.type,
      agentId: joinedRun.target.agentId,
      providerId: joinedRun.target.providerId,
    }
    const target = resolveRestoredChatTarget(
      conversation,
      chatTargets,
      defaultChatTarget,
    )
    const ownedBy = conversationOwner(conversation, target)
    setOwner(ownedBy && { conversationId: conversation.id, target: ownedBy })
    if (target) showConversationTarget(target)
    else clearConversationTarget()
  }, [
    joinedRun,
    isLoadingProviders,
    chatTargets,
    defaultChatTarget,
    showConversationTarget,
    clearConversationTarget,
  ])

  // A side panel reopened on its tab shows the chat it last had, even when no
  // server route is left (the chat was picked from history or the server
  // restarted). Opened or sent chats mark the selection touched so a slow read
  // never replaces one the user already moved to.
  const initialPanelConversationRef = useRef(conversationId)
  const initialConversationIdParamRef = useRef(conversationIdParam)

  /**
   * Tells the background that this home page tab no longer shows its chat, so
   * the chat does not come back in the side panel of the tab's next page. The
   * chat named in the address counts too: it may still have been loading.
   */
  const leaveHomeChat = useCallback((stillShown?: string | null) => {
    if (optionsRef.current?.origin !== 'newtab') return
    const left = new Set([
      initialConversationIdParamRef.current,
      conversationIdRef.current,
    ])
    for (const id of left) {
      if (!id || id === stillShown) continue
      void sendRuntimeMessage(RuntimeMessageType.leaveHomeChat, {
        conversationId: id,
      }).catch(() => undefined)
    }
  }, [])

  // Going to another page of the app or to another chat. A tab that goes to a
  // website takes its chat along: the page is gone then and this never runs.
  useEffect(
    () => () =>
      leaveHomeChat(
        new URLSearchParams(location.hash.split('?')[1]).get('conversationId'),
      ),
    [leaveHomeChat],
  )
  useEffect(() => {
    if (optionsRef.current?.origin === 'newtab') return
    if (initialConversationIdParamRef.current) return
    const lookup = rememberedChatLookupRef.current
    if (!lookup.pending || lookup.closed) return
    let cancelled = false
    let unwatchViews: (() => void) | undefined
    const onTimeout = () => {
      if (cancelled) return
      // Only a waiting send is limited; without one the restore keeps trying.
      if (pendingMessagesRef.current.length > 0) {
        closeRememberedChatLookup()
        return
      }
      lookup.timer = setTimeout(onTimeout, REMEMBERED_CHAT_WAIT_MS)
    }
    lookup.timer = setTimeout(onTimeout, REMEMBERED_CHAT_WAIT_MS)
    void (async () => {
      const pendingTab = panelTabRef.current ?? resolvePanelTabId()
      panelTabRef.current = pendingTab
      const tabId = await pendingTab
      if (cancelled) return
      if (tabId === undefined) {
        closeRememberedChatLookup()
        return
      }
      const [views, selections] = await Promise.all([
        conversationPanelViewsStorage.getValue(),
        conversationPanelSelectionsStorage.getValue(),
      ])
      if (cancelled) return
      const stored = selections[String(tabId)]
      const attempt = (
        currentViews: Awaited<
          ReturnType<typeof conversationPanelViewsStorage.getValue>
        >,
      ) => {
        if (cancelled || lookup.closed) return
        if (
          !stored ||
          selectionTouchedRef.current ||
          // A routed panel is restored by its attachment, preserving its run.
          currentViews[String(tabId)] ||
          conversationIdRef.current !== initialPanelConversationRef.current ||
          openingConversationRef.current !== undefined
        ) {
          closeRememberedChatLookup()
          return
        }
        lookup.storedId = stored
        selectionTouchedRef.current = true
        setSearchParamsRef.current(
          { conversationId: stored },
          { replace: true },
        )
      }
      unwatchViews = conversationPanelViewsStorage.watch((next) =>
        attempt(next),
      )
      attempt(views)
    })().catch((error) => {
      logError(error, { operation: 'restore-panel-conversation' })
      closeRememberedChatLookup()
    })
    return () => {
      cancelled = true
      if (lookup.timer !== undefined) {
        clearTimeout(lookup.timer)
        lookup.timer = undefined
      }
      unwatchViews?.()
    }
  }, [closeRememberedChatLookup])

  // The URL is retained in new tabs for refresh/back navigation. Its keyed
  // provider isolates each selection; sidepanel keeps its existing transient URL.
  // biome-ignore lint/correctness/useExhaustiveDependencies: target selection changes during restore; only restart for route/load/retry changes
  useEffect(() => {
    if (!conversationIdParam) return
    if (restoredConversationId === conversationIdParam) return

    if (isLoadingProviders || isLoadingAgentUrl) return
    let cancelled = false
    setRestoreError(null)
    viewGenerationRef.current += 1
    openingConversationRef.current = conversationIdParam
    void restoreServerConversation({
      conversationId: conversationIdParam,
      fetchConversation: async (id) => {
        await detachView()
        const saved = await fetchServerConversation(id)
        // Reading a damaged chat leaves a message for the user.
        void queryClient.invalidateQueries({
          queryKey: DATABASE_NOTICE_QUERY_KEYS.all,
        })
        if (saved) return saved
        // Never saved (incognito, a scheduled task) or not saved yet: show the
        // run while it is live.
        const run = await askConversationRunState(
          agentUrlRef.current ?? (await resolveAgentServerUrl()),
          id,
        )
        // Not an answer: taking the chat for gone would make this tab forget
        // it, and one that was never saved is in no history either.
        if (run === 'unknown') throw new Error('Conversation state is unknown')
        if (run?.status !== 'running') return null
        if (run.incognito) setIncognitoConversationId(id)
        return {
          id,
          messages: run.messages,
          targetType: run.target?.type,
          agentId: run.target?.agentId,
          providerId: run.target?.providerId,
        }
      },
      isCancelled: () => cancelled,
      onRestore: async (conversation) => {
        // Point the surface at the conversation's own agent before enabling the
        // composer. ACP sessions are keyed by both conversation and agent, so a
        // different agent would lose their context. This is deliberately not
        // selectChatTarget: reopening an old chat must not overwrite the agent
        // saved for new chats.
        const target = resolveRestoredChatTarget(
          conversation,
          chatTargets,
          defaultChatTarget,
        )
        // Without its own agent the chat goes to the one for new chats, never
        // to the agent of the chat shown before it.
        if (target) showConversationTarget(target)
        else clearConversationTarget()
        const ownedBy = conversationOwner(conversation, target)
        setOwner(
          ownedBy && { conversationId: conversation.id, target: ownedBy },
        )
        if (cancelled) return
        if (conversation.accessMode)
          rememberServerMode(conversation.id, conversation.accessMode)
        // ACP conversations resume on the model they were last pinned to, so a
        // reopened chat does not silently switch models. An agent that takes
        // over from a deleted one is of the same kind, so it has that model
        // too. An older row's provider pin is not mistaken for its model.
        setAcpModelId(
          target?.kind === 'acp' && !conversation.providerId
            ? conversation.modelId
            : undefined,
        )
        const id = conversation.id as ReturnType<typeof crypto.randomUUID>
        viewGenerationRef.current += 1
        openingConversationRef.current = undefined
        conversationIdRef.current = id
        messagesRef.current = conversation.messages
        setConversationId(id)
        setMessages(conversation.messages)
        // Errors and waiting messages belong to the conversation left behind.
        clearError()
        setPendingSteers(() => [])
        // Its runs routed to this tab show here again, even if this panel
        // left it earlier.
        attachmentRef.current?.follow(id)
        rememberConversation(id)
        // The conversation may have a run still going in the background (its
        // panel was closed, it was started from the phone, or it was resumed
        // after a restart). The saved history lags behind it, so show the
        // live run and follow it. Not tied to this effect: the side panel
        // clears the URL parameter as soon as the restore settles, which
        // re-runs the effect, and that must not drop the live run. A later
        // switch of conversation cancels it instead.
        void attachLiveRun(id, () => conversationIdRef.current !== id)
      },
      onMissing: async (stillWanted) => {
        // A chat that was never saved (incognito, or one not written yet) is
        // not a chat that went missing.
        if (options?.origin === 'newtab') {
          const known = await isKnownConversation(conversationIdParam)
          if (!stillWanted() || !known) return
          setRestoreError(
            'This conversation is no longer available. Choose another conversation or start a new one.',
          )
        } else {
          const known = await isKnownConversation(conversationIdParam)
          if (!stillWanted()) return
          if (known) toast.error('This conversation is no longer available.')
          forgetConversation(conversationIdParam)
        }
      },
      onError: (error) => {
        if (options?.origin === 'newtab')
          setRestoreError('Couldn’t open this conversation. Please try again.')
        else toast.error('Couldn’t open this conversation. Please try again.')
        logError(error, { conversationId: conversationIdParam })
      },
      onSettled: () => {
        if (openingConversationRef.current === conversationIdParam)
          openingConversationRef.current = undefined
        setRestoredConversationId(conversationIdParam)
        if (options?.origin !== 'newtab') setSearchParams({}, { replace: true })
        const deleted = [...deletedWhileOpeningRef.current]
        deletedWhileOpeningRef.current = new Set()
        // The one that did not load left its deleted chat on screen.
        for (const id of deleted) leaveDeletedConversation(id)
      },
    })
    return () => {
      cancelled = true
      if (openingConversationRef.current === conversationIdParam)
        openingConversationRef.current = undefined
    }
  }, [
    conversationIdParam,
    isLoadingProviders,
    isLoadingAgentUrl,
    restoreAttempt,
  ])

  // A branch opened for edit-and-resend or replay carries a message to send.
  // It is claimed only once this session has restored that exact
  // conversation, so the text lands in the branch, never in the source.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sendMessage is recreated every render; the trigger is the restore settling
  useEffect(() => {
    if (isRestoringConversation) return
    if (restoredConversationId !== conversationId) return
    const pending = takeSendAfterOpen(conversationId)
    if (pending) sendMessage(pending)
  }, [conversationId, isRestoringConversation, restoredConversationId])

  // Keep messagesRef in sync on every change (cheap ref assignment)
  useEffect(() => {
    messagesRef.current = messages
    syncExecutionHistory(messages, status)
  }, [messages, status, syncExecutionHistory])

  // Save conversation only after a turn terminates — not on every token
  const previousStatusRef = useRef(status)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only save when a turn terminates
  useEffect(() => {
    const justFinished = didStreamingTurnFinish(
      previousStatusRef.current,
      status,
    )
    previousStatusRef.current = status

    if (!justFinished) return

    // Clear the selected text that was sent with this request, unless the
    // user chose a different selection on that tab while it was working.
    const pending = pendingSelectionRef.current
    if (status === 'ready' && pending) {
      pendingSelectionRef.current = null
      const { tabKey } = pending
      const isSame = (entry?: { text: string; timestamp?: number }) =>
        entry?.text === pending.text && entry.timestamp === pending.timestamp
      const local = selectionMapRef.current[tabKey]
      if (isSame(local)) delete selectionMapRef.current[tabKey]
      selectedTextStorage.getValue().then((map) => {
        if (isSame(map[tabKey])) {
          const { [tabKey]: _, ...rest } = map
          selectedTextStorage.setValue(rest)
        }
      })
    }

    const messagesToSave = getPersistableMessages(messages)
    if (messagesToSave.length === 0) return

    // The local server persists every turn during /chat, so the client has no
    // history write of its own left. Incognito still writes nowhere (#1189).
    if (persistHistory)
      void queryClient.invalidateQueries({
        queryKey: [SERVER_CONVERSATIONS_QUERY_KEY],
      })
  }, [status])

  // Save the in-flight conversation before it can be lost: on page hide (full
  // navigation, tab switch, close) and on unmount, because an in-app SPA route
  // The durable turn buffer and its flush lived here to survive an
  // interrupted cloud upload. The local server persists each turn during
  // /chat, so there is nothing left to buffer.

  const isIntegrationsSynced = options?.isIntegrationsSynced ?? true
  const isIntegrationsSyncedRef = useRef(isIntegrationsSynced)
  /**
   * Sends held while something was still loading, in the order they were made.
   *
   * A list rather than one slot. A send that lands here clears the composer,
   * so a second one during the same wait used to replace the first and the
   * first was never dispatched: the user watched their message disappear.
   */
  const pendingMessagesRef = useRef<
    Array<{
      text: string
      action?: ChatAction
      files?: FileUIPart[]
      /** Set when held for a conversation still loading, not the shown one. */
      conversationId?: string
      /** The active tab when a new-tab-page message was sent. */
      activeTab?: Promise<chrome.tabs.Tab | undefined>
    }>
  >([])
  /** The sending page's active tab, captured before a new-tab send is held. */
  const newtabActiveTabsRef = useRef(
    new Map<string, Promise<chrome.tabs.Tab | undefined>>(),
  )

  // A send made before the remembered chat was known waits for that chat's
  // restore to settle: it goes into that chat once shown, or into the new chat
  // shown instead when it cannot be opened, so the text is not lost.
  useEffect(() => {
    const lookup = rememberedChatLookupRef.current
    if (!lookup.pending || lookup.storedId === undefined) return
    if (!isRestoringConversation || conversationIdParam !== lookup.storedId)
      return
    lookup.pending = false
    lookup.closed = true
    if (lookup.timer !== undefined) {
      clearTimeout(lookup.timer)
      lookup.timer = undefined
    }
    setIsLookingUpRememberedChat(false)
  }, [conversationIdParam, isRestoringConversation])

  // Both Send and Retry own POST streams. Adopt their assignment once without
  // interrupting the request; later runs from another panel still hydrate.
  const runLocalRequest = useCallback((request: () => Promise<void>) => {
    const id = conversationIdRef.current
    return viewTransitionRef.current.then(async () => {
      if (conversationIdRef.current !== id) return
      localStreamConversationRef.current = id
      localStreamRunRef.current = undefined
      attachmentRef.current?.beginLocalTurn(id)
      const pending = request()
      streamRequestRef.current = pending
      try {
        await pending
      } finally {
        if (streamRequestRef.current === pending)
          localStreamConversationRef.current = undefined
      }
    })
  }, [])

  const dispatchMessage = useCallback(
    (
      text: string,
      files?: FileUIPart[],
      action?: ChatAction,
      activeTab?: Promise<chrome.tabs.Tab | undefined>,
    ) => {
      // Returns the turn's promise so a caller sending several can wait for
      // each before starting the next.
      return runLocalRequest(() => {
        startExecutionTask({
          conversationId: conversationIdRef.current,
          promptText: text,
        })
        const id = crypto.randomUUID()
        if (activeTab) newtabActiveTabsRef.current.set(id, activeTab)
        const next = new Map(sentActionsRef.current).set(id, { text, action })
        sentActionsRef.current = next
        setSentActions(next)
        const sending = baseSendMessage({
          id,
          role: 'user',
          parts: [...(files ?? []), { type: 'text', text }],
        })
        if (activeTab) {
          const forget = () => newtabActiveTabsRef.current.delete(id)
          void sending.then(forget, forget)
        }
        return sending
      }).catch((error) => logError(error))
    },
    [baseSendMessage, runLocalRequest, startExecutionTask],
  )

  useEffect(() => {
    isIntegrationsSyncedRef.current = isIntegrationsSynced
  }, [isIntegrationsSynced])

  // Flushes what `sendMessage` held while something was still loading. It waits
  // on the target lists too: a queued message dispatched before they settle
  // would name no provider and come back as a server-side rejection.
  useEffect(() => {
    if (!isSettled || pendingMessagesRef.current.length === 0) return
    if (isRestoringConversation || isLookingUpRememberedChat) return

    // A message held for a conversation that did not open belongs to a
    // restore that settled without showing that chat; do not send it later.
    pendingMessagesRef.current = pendingMessagesRef.current.filter(
      (pending) =>
        pending.conversationId === undefined ||
        pending.conversationId === conversationId,
    )
    if (pendingMessagesRef.current.length === 0) return

    if (!hasAnyTarget) {
      // The wait resolved to nothing connected. Say so, and keep the messages:
      // connecting a provider re-runs this and sends them, so a handoff whose
      // query parameters are already gone is not lost.
      setSendAttemptBlocked(true)
      return
    }

    if (!isIntegrationsSynced || !agentServerUrl) return

    // Taken before the first await so a re-run cannot dispatch them twice.
    const queued = pendingMessagesRef.current
    pendingMessagesRef.current = []

    void drainPendingSends(queued, (pending) =>
      dispatchMessage(
        pending.text,
        pending.files,
        pending.action,
        pending.activeTab,
      ),
    )
  }, [
    agentServerUrl,
    conversationId,
    dispatchMessage,
    hasAnyTarget,
    isIntegrationsSynced,
    isLookingUpRememberedChat,
    isRestoringConversation,
    isSettled,
  ])

  /**
   * Sends, or reports why it did not.
   *
   * The boolean matters: callers clear the composer after this returns, so a
   * refusal that looked like a send would take the user's draft with it. Every
   * chat surface funnels through here, so the no-provider guard only has to
   * exist once.
   */
  const sendMessage = (params: {
    text: string
    action?: ChatAction
    files?: FileUIPart[]
  }): boolean => {
    // On the new tab page the sender is the active tab now, even if the user
    // switches tabs while the message is held.
    const activeTab =
      optionsRef.current?.origin === 'newtab'
        ? chrome.tabs
            .query({ active: true, currentWindow: true })
            .then(([tab]) => tab)
            .catch(() => undefined)
        : undefined
    // A message typed while the remembered or opened chat is still loading
    // stays for that chat; it is sent once that chat has loaded.
    const restoringId = restoringConversationIdRef.current
    if (restoringId) {
      pendingMessagesRef.current.push({
        ...params,
        conversationId: restoringId,
        activeTab,
      })
      return true
    }
    const lookup = rememberedChatLookupRef.current
    if (lookup.pending) {
      pendingMessagesRef.current.push({ ...params, activeTab })
      return true
    }
    const decision = decideChatSend({
      isRestoring: false,
      hasRestoreError: Boolean(restoreError),
      isSettled: isSettledRef.current,
      hasAnyTarget: hasAnyTargetRef.current,
      isIntegrationsSynced: isIntegrationsSyncedRef.current,
      hasAgentUrl: Boolean(agentUrlRef.current),
    })

    if (decision === 'drop') return false
    if (decision === 'refuse') {
      setSendAttemptBlocked(true)
      return false
    }
    if (decision === 'queue') {
      // Retained, not refused: it still reaches the model once the wait is
      // over, so the caller is right to clear the composer.
      pendingMessagesRef.current.push({ ...params, activeTab })
      return true
    }

    dispatchMessage(params.text, params.files, params.action, activeTab)
    return true
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: only need to run this once
  useEffect(() => {
    const unwatch = searchActionsStorage.watch((storageAction) => {
      // A hand-off may still carry a legacy `mode`; there is one mode now, so
      // it is ignored.
      if (storageAction) {
        sendMessage({ text: storageAction.query, action: storageAction.action })
      }
    })
    return () => unwatch()
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: only need to run this once
  useEffect(() => {
    const unwatch = stopAgentStorage.watch((signal) => {
      if (signal && signal.conversationId === conversationIdRef.current) {
        stop()
        stopAgentStorage.setValue(null)
      }
    })
    return () => unwatch()
  }, [])

  const discardServerSession = useCallback((conversationId: string) => {
    const serverUrl = agentUrlRef.current
    if (!serverUrl) return
    void fetch(`${serverUrl}/chat/${encodeURIComponent(conversationId)}`, {
      method: 'DELETE',
      keepalive: true,
    })
      .then((response) => {
        if (!response.ok && response.status !== 404) {
          throw new Error(`Session cleanup failed (${response.status})`)
        }
      })
      .catch((error) => {
        logError(error, { conversationId })
      })
  }, [])

  const resetConversationState = () => {
    const previousConversationId = conversationIdRef.current
    restoringConversationIdRef.current = undefined
    closeRememberedChatLookup()
    pendingMessagesRef.current = []
    localStreamConversationRef.current = undefined
    // Another tab may show this conversation too, and its agent may be working
    // for that tab: then only this tab leaves it.
    void isShownInAnotherView(previousConversationId, viewId).then((shown) => {
      if (!shown) discardServerSession(previousConversationId)
    })
    // This tab now owns a different conversation. Detaching it on the server
    // stops a heartbeat from routing the tab back to the old one; other tabs
    // keep their own conversations.
    releasePanelTab(previousConversationId)
    forgetConversation(previousConversationId)
    leaveHomeChat()
    const nextId = crypto.randomUUID()
    viewGenerationRef.current += 1
    startedHereRef.current.add(nextId)
    conversationIdRef.current = nextId
    viewTransitionRef.current = detachView().then(() => {
      if (conversationIdRef.current !== nextId) return
      messagesRef.current = []
      setConversationId(nextId)
      setMessages([])
      clearError()
    })
    setPendingSteers(() => [])
    setSentActions(new Map())
    setAcpModelId(undefined)
    setRestoredConversationId(null)
    setRestoreError(null)
    // Clearing the restore param also cancels any in-flight logged-out restore
    // (via the restore effect's cleanup), so a stale response can't revive the
    // old conversation over this new blank session.
    setSearchParams({}, { replace: true })
  }

  // The kind of the target this chat belongs to, once that one was deleted.
  // Gone with the next message: the chat then belongs to whoever answers it.
  const lostTarget =
    areTargetsKnown &&
    messages.length > 0 &&
    owner?.conversationId === conversationId &&
    !chatTargets.some(
      (target) =>
        target.kind === owner.target.kind && target.id === owner.target.id,
    )
      ? owner.target.kind
      : undefined

  const handleSelectProvider = (provider: Provider) => {
    const target = chatTargets.find(
      (candidate) =>
        candidate.id === provider.id && candidate.kind === provider.kind,
    )
    if (!target) return

    // A chat whose agent was deleted stays open for the one picked to go on
    // with it. That is a pick for this chat, not for new ones.
    if (lostTarget) {
      showConversationTarget(target)
      setAcpModelId(undefined)
      return
    }

    const previousTarget = selectedChatTargetRef.current

    void selectChatTarget(target).catch((error) => {
      logError(error, {
        message: 'Failed to persist sidepanel chat target selection',
        targetId: target.id,
        targetKind: target.kind,
      })
    })

    if (
      previousTarget &&
      (previousTarget.kind !== target.kind ||
        previousTarget.id !== target.id) &&
      messagesRef.current.length > 0
    ) {
      resetConversationState()
    } else if (
      previousTarget &&
      previousTarget.kind === 'acp' &&
      (previousTarget.kind !== target.kind || previousTarget.id !== target.id)
    ) {
      // A model chosen for the previous agent means nothing to the next one.
      setAcpModelId(undefined)
    }
  }

  /**
   * Runs this conversation on the chosen model and remembers the choice.
   *
   * It is pinned on the conversation row and kept as the user's sticky choice
   * for the agent, so a new chat, another tab, or an app restart keeps running
   * the model the user picked. Choosing "Agent default" clears only that
   * sticky choice; the default configured in agent settings is never written
   * from here.
   */
  const handleAcpModelChange = (modelId: string | undefined) => {
    setAcpModelId(modelId)
    const target = selectedChatTargetRef.current
    if (target?.kind !== 'acp') return
    // Applied locally first so this panel never runs a turn on the stale
    // choice while the storage write round-trips.
    setAcpModelPreferences((current) =>
      withAcpModelPreference(current, target.agentId, modelId),
    )
    const conversationId = conversationIdRef.current
    // Best-effort: before the first turn the conversation has no server row and
    // pinning answers 404, which the helper reports as "not pinned".
    void persistAcpModelChoice(target.agentId, modelId, {
      pinConversation: (pin) => pinServerConversation(conversationId, pin),
      savePreference: saveAcpModelPreference,
    }).then((failures) => {
      for (const error of failures) {
        logError(error, {
          operation: 'persist-acp-model-choice',
          conversationId,
          agentId: target.agentId,
        })
      }
    })
  }

  const getActionForMessage = (message: UIMessage) => {
    if (message.role !== 'user') return undefined
    return sentActionOf(sentActions, message)
  }

  /**
   * Sends an instruction to the run that is already live, without stopping it.
   *
   * It is shown above the composer (queued, editable) rather than inserted
   * into the transcript: changing useChat's messages while it streams makes
   * ai@7 push a duplicate of the streaming assistant message. When the run
   * ends, the server's transcript replaces the streamed one with the message
   * where the agent received it. If the turn ended between the click and the
   * request, the server answers 409 and the message is sent as a normal new
   * turn instead, so nothing is lost either way.
   *
   * With `now` ("steer now") the server also cuts the current turn short, so
   * the message becomes the run's next turn right away instead of waiting for
   * the next model step or, for an ACP agent, the end of the turn.
   */
  const steerMessage = (params: {
    text: string
    now?: boolean
    /** The chat it was written in, when another one may be open by now. */
    conversation?: string
    /** The tab it was written in, when it is sent again. */
    tab?: Promise<chrome.tabs.Tab | undefined>
  }): boolean => {
    const text = params.text.trim()
    if (!text) return false
    const id = crypto.randomUUID()
    const conversation = params.conversation ?? conversationIdRef.current
    // Taken now: the user may switch tabs right after. A tab that can't be
    // read must not cost the user their message.
    const tab = params.tab ?? sendingTab().catch(() => undefined)
    if (conversation === conversationIdRef.current) {
      setPendingSteers((previous) => [...previous, { id, text, posted: false }])
    }
    void (async () => {
      try {
        const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
        const browserContext = buildRequestBrowserContext({
          activeTab: await tab,
          enabledMcpServers: [],
          customMcpServers: [],
        })
        const response = await fetch(
          `${serverUrl}/chat/${encodeURIComponent(conversation)}/steer`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // The local chip and the server's queue entry share this id, so
            // an edit or cancel applies to both.
            body: JSON.stringify({
              message: text,
              id,
              ...(params.now && { now: true }),
              ...(browserContext && { browserContext }),
            }),
          },
        )
        if (response.ok) {
          steeredConversationsRef.current.add(conversation)
          const body = (await response.json().catch(() => ({}))) as {
            steer?: PendingSteer | null
          }
          setPendingSteers((previous) =>
            previous.map((steer) =>
              steer.id === id ? { ...steer, posted: true } : steer,
            ),
          )
          const queryKey = CHAT_PLATFORM_QUERY_KEYS.steers(conversation)
          // Seed the queue so the chip reads "queued" before the next poll.
          if (body.steer) {
            const accepted = body.steer
            queryClient.setQueryData<PendingSteer[]>(queryKey, (previous) => [
              ...(previous ?? []).filter((steer) => steer.id !== accepted.id),
              accepted,
            ])
          }
          void queryClient.invalidateQueries({ queryKey })
          return
        }
        setPendingSteers((previous) =>
          previous.filter((steer) => steer.id !== id),
        )
        // 409: the run ended between the click and the request, so the
        // message starts a new turn. Any other refusal is a failure.
        if (steerOutcome(response.status) === 'new-turn') {
          // Only into the conversation it was written for: if the view moved
          // to another one meanwhile, the text goes back to the user.
          if (conversationIdRef.current === conversation) {
            dispatchMessage(text)
            return
          }
          throw new Error('Steer target is no longer shown')
        }
        throw new Error(`Steer failed (${response.status})`)
      } catch (error) {
        setPendingSteers((previous) =>
          previous.filter((steer) => steer.id !== id),
        )
        // The composer was already cleared: keep the text reachable.
        toast.error('Couldn’t send that message to the agent.', {
          description: text.length > 120 ? `${text.slice(0, 119)}…` : text,
          // Until it is closed or sent: nothing else holds the text.
          duration: Number.POSITIVE_INFINITY,
          action: {
            label: 'Retry',
            onClick: () => {
              const sent = steerMessageRef.current({
                text,
                now: params.now,
                conversation,
                tab,
              })
              // Another chat may be open, which has nothing to scroll to.
              const isShown = conversationIdRef.current === conversation
              if (sent && isShown) options?.onRetriedSend?.()
            },
          },
        })
        logError(error, { operation: 'steer-conversation' })
      }
    })()
    return true
  }

  steerMessageRef.current = steerMessage

  /** Applies a queued steer's edit (or cancel, with null) to the local chip. */
  const reviseSteerMessage = (id: string, text: string | null) => {
    setPendingSteers((previous) => reviseLocalSteers(previous, id, text))
  }

  /** Makes a paused goal active again and continues working on it. */
  const resumeGoal = async (): Promise<boolean> => {
    if (!goal) return false
    // Setting the same text makes it active again on the server.
    if (!(await setConversationGoal(goal.text))) return false
    // A live run checks for an active goal when its turn ends, so it picks
    // the goal up by itself; otherwise a turn starts the loop.
    if (status === 'streaming' || status === 'submitted') return true
    return sendMessage({ text: GOAL_RESUME_MESSAGE })
  }

  /**
   * Detaches this panel's tab from a conversation it is leaving, without
   * touching that conversation's server session or run. Without this, a later
   * turn of the old conversation would route the tab back to it.
   */
  const releasePanelTab = (previousConversationId: string) => {
    attachmentRef.current?.retire(previousConversationId)
    void (async () => {
      const tabId = await owningTab()
      if (tabId === undefined) return
      const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
      // Routing only: the old conversation's run may still be working in
      // this tab, and its glow and favicon dot must stay.
      await fetch(`${serverUrl}/chat/panels/${tabId}?scope=panel`, {
        method: 'DELETE',
      }).catch(() => undefined)
      const views = await conversationPanelViewsStorage.getValue()
      if (views[String(tabId)]) {
        delete views[String(tabId)]
        await conversationPanelViewsStorage.setValue(views)
      }
    })().catch(() => undefined)
  }

  /**
   * Shows a stored conversation in this tab, optionally scrolling to one of
   * its messages. Unlike "+ new conversation" the conversation being left is
   * kept intact: its server session and any running turn continue.
   */
  const openConversation = (
    id: string,
    openOptions?: { focusMessageId?: string },
  ) => {
    if (openOptions?.focusMessageId) {
      requestMessageFocus(id, openOptions.focusMessageId)
    }
    if (id === conversationIdRef.current) {
      // Already shown here: just go back to it from the history screen.
      if (options?.origin !== 'newtab') navigate('/')
      return
    }
    pendingMessagesRef.current = []
    closeRememberedChatLookup()
    setRestoredConversationId(null)
    setRestoreError(null)
    if (options?.origin === 'newtab') {
      // The new tab keys its session provider by this param, so changing it
      // mounts a fresh session that restores `id`.
      setSearchParams({ conversationId: id })
      return
    }
    // Until its history loads, neither routing nor a live-run lookup for the
    // conversation being left may land in this view.
    openingConversationRef.current = id
    releasePanelTab(conversationIdRef.current)
    navigate(`/?conversationId=${encodeURIComponent(id)}`)
  }

  useRequestedConversation(openConversation, options?.origin !== 'newtab')

  /** The tabs attached to a message, to send with it again. */
  const actionForResend = (
    message: UIMessage,
    text: string,
  ): ChatAction | undefined => {
    const action = getActionForMessage(message)
    if (text === messageRawText(message)) return action
    // The transcript shows the action's words, so an edit needs its own.
    return action?.tabs?.length
      ? createRooAction({ message: text, tabs: action.tabs })
      : undefined
  }

  const branchWith = async (
    message: UIMessage,
    mode: 'through' | 'before',
    resend?: { text: string },
  ): Promise<boolean> => {
    try {
      const { id } = await forkConversation({
        conversationId: conversationIdRef.current,
        messageId: message.id,
        mode,
        hint: buildForkHint(messagesRef.current, message),
      })
      if (resend) {
        const files = messageFiles(message)
        queueSendAfterOpen(id, {
          text: resend.text,
          files: files.length > 0 ? files : undefined,
          action: actionForResend(message, resend.text),
        })
      }
      openConversation(id)
      return true
    } catch (error) {
      if (error instanceof ForkUnavailableError) {
        toast.error(error.message)
      } else {
        toast.error('Couldn’t create the branch. Please try again.')
        logError(error, { operation: 'fork-conversation', mode })
      }
      return false
    }
  }

  /** "Branch from here": a new conversation through this message. */
  const branchFromMessage = (message: UIMessage) =>
    branchWith(message, 'through')

  /**
   * Edit-and-resend: branch just before this user message and send the edited
   * text there. The original conversation keeps the message as it was.
   */
  const editAndResend = (message: UIMessage, text: string) => {
    const next = text.trim()
    if (!next || message.role !== 'user') return Promise.resolve(false)
    return branchWith(message, 'before', { text: next })
  }

  /** Replay: the same request again, as a new turn in a fresh branch. */
  const replayTurn = (message: UIMessage) => {
    // The prompt exactly as sent, not the whitespace-collapsed match text.
    const text = resumedRequestOf(message) ?? messageRawText(message)
    if (!text.trim() || message.role !== 'user') return Promise.resolve(false)
    return branchWith(message, 'before', { text })
  }

  const refreshGoal = useCallback(async () => {
    const id = conversationIdRef.current
    try {
      const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
      const response = await fetch(
        `${serverUrl}/chat/${encodeURIComponent(id)}/goal`,
      )
      if (!response.ok) return
      const data = (await response.json()) as {
        goal: ConversationGoalView | null
      }
      if (conversationIdRef.current === id) setGoalView(data.goal)
    } catch {
      // A goal read is best effort; the composer still works without it.
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch only when the conversation or server changes
  useEffect(() => {
    void refreshGoal()
  }, [conversationId, agentServerUrl, refreshGoal])

  // Try again of a failed run makes its paused goal active on the server.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch only when a turn begins to stream
  useEffect(() => {
    if (status === 'streaming' && goal?.status === 'paused') void refreshGoal()
  }, [status, refreshGoal])

  settleRunViewRef.current = async () => {
    const id = conversationIdRef.current
    void refreshGoal()
    if (
      pendingSteersRef.current.length === 0 &&
      !steeredConversationsRef.current.has(id)
    )
      return
    try {
      const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
      const state = await fetchConversationRunState(serverUrl, id)
      if (conversationIdRef.current !== id) return
      // A run still going is a follow-up that took the messages; the panel
      // attachment shows it, and without one this view follows it itself. A
      // finished one has them in its history.
      if (state.status !== 'running') {
        // A message that never got there is only on this screen.
        if (!hasLastRequest(messagesRef.current, state.messages)) {
          setPendingSteers(() => [])
          return
        }
        steeredConversationsRef.current.delete(id)
        messagesRef.current = state.messages
        setMessages(state.messages)
      } else if (
        mustFollowRun(
          state.status,
          followedRunRef.current === `${id}:${state.runId}`,
        )
      ) {
        void attachLiveRunRef.current(
          id,
          () => conversationIdRef.current !== id,
        )
      }
      setPendingSteers(() => [])
    } catch (error) {
      // Chips must not outlive the run; a reload shows the server's history.
      if (conversationIdRef.current === id) setPendingSteers(() => [])
      logError(error, { operation: 'settle-steered-run' })
    }
  }

  const setConversationGoal = async (text: string | null): Promise<boolean> => {
    try {
      const serverUrl = agentUrlRef.current ?? (await resolveAgentServerUrl())
      const response = await fetch(
        `${serverUrl}/chat/${encodeURIComponent(conversationIdRef.current)}/goal`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ goal: text, persist: persistRef.current }),
        },
      )
      if (!response.ok) return false
      const data = (await response.json()) as {
        goal: ConversationGoalView | null
      }
      setGoalView(data.goal ?? null)
      return true
    } catch {
      return false
    }
  }

  /**
   * Retry of the last turn. A message the server already has is not sent again
   * when a run is working on it or has answered it (it was handed to the live
   * run as a steer, or only the connection was lost): Retry shows that run
   * instead.
   */
  const retryLastTurn = async () => {
    if (retryingRef.current) return
    retryingRef.current = true
    retryStoppedRef.current = false
    const conversation = conversationIdRef.current
    try {
      const failedId = lastRequest(messagesRef.current)?.id
      // Not if the user stopped it or sent something else meanwhile.
      const isStillWanted = (id: string) =>
        !retryStoppedRef.current &&
        conversationIdRef.current === id &&
        lastRequest(messagesRef.current)?.id === failedId
      let transcript: UIMessage[] | undefined
      const show = (messages: UIMessage[]) => {
        messagesRef.current = messages
        setMessages(messages)
      }
      await runRetryLastTurn({
        conversation,
        lastUserMessageId: lastRequest(messagesRef.current)?.id,
        retryAction: async (id, messageId) => {
          const action = await handedOffSendsRef.current.retryAction(
            id,
            messageId,
          )
          if (action === 'show-run') return action
          const serverUrl =
            agentUrlRef.current ?? (await resolveAgentServerUrl())
          // One limit for all questions: sending the message is what counts.
          const signal = AbortSignal.timeout(RETRY_CHECK_MS)
          retryAccessModeRef.current = askAccessMode(id, signal)
          const state = await fetchConversationRunState(
            serverUrl,
            id,
            fetch,
            signal,
          ).catch(() => undefined)
          const shown = messagesRef.current
          if (state) {
            const step = retryStep(shown, state)
            if (step === 'show-run') {
              if (state.status !== 'running') transcript = state.messages
              return step
            }
            // What the server kept of the failed turn is what goes on.
            if (
              step === 'resend-later' ||
              hasLastRequest(shown, state.messages)
            )
              transcript = state.messages
            return 'resend'
          }
          if (!lostConnectionRef.current) return 'resend'
          const saved = await fetchServerConversation(id, signal).catch(
            () => null,
          )
          if (
            !saved ||
            !savedAnswer(shown, saved.messages) ||
            lacksAnswer(saved.messages)
          )
            return 'resend'
          transcript = saved.messages
          return 'show-run'
        },
        // The error is only hidden until it is known what happens next, so it
        // can be tried again if this is stopped or fails.
        clearError: () => setCheckingRetryOf(conversation),
        isSameConversation: isStillWanted,
        resend: async () => {
          // Waited for before the error goes, so a Stop meanwhile leaves it.
          await retryAccessModeRef.current?.answer
          if (!isStillWanted(conversation)) return
          clearError()
          show(withRetriedTurn(transcript ?? messagesRef.current))
          steeredConversationsRef.current.add(conversation)
          await runLocalRequest(() => {
            const sending = regenerate()
            setCheckingRetryOf(undefined)
            return sending
          })
        },
        showRun: async (id) => {
          if (transcript) {
            clearError()
            show(transcript)
            return
          }
          const serverUrl =
            agentUrlRef.current ?? (await resolveAgentServerUrl())
          const state = await fetchConversationRunState(serverUrl, id)
          if (conversationIdRef.current !== id) return
          clearError()
          if (state.status === 'running') {
            await attachLiveRunRef.current(
              id,
              () => conversationIdRef.current !== id,
            )
            return
          }
          show(state.messages)
        },
      })
    } catch (error) {
      logError(error, { operation: 'retry-last-turn' })
    } finally {
      retryingRef.current = false
      retryAccessModeRef.current = undefined
      setCheckingRetryOf(undefined)
      onSendSettled()
    }
  }
  const isCheckingRetry =
    checkingRetryOf === conversationId && status !== 'streaming'
  const isUnanswered = useUnansweredTurn({
    conversationId,
    messages,
    isIdle:
      status === 'ready' &&
      !isCheckingRetry &&
      !chatError &&
      canSend &&
      pendingSteers.length === 0 &&
      !runningConversations.some(
        (run) => run.conversationId === conversationId,
      ),
    wasStopped: stoppedChat === conversationId,
    resolveServerUrl: async () =>
      agentUrlRef.current ?? (await resolveAgentServerUrl()),
  })

  const resetConversation = () => {
    resetConversationState()
    // A new chat starts from the saved default, not from the agent the last
    // conversation happened to be pinned to.
    clearConversationTarget()
    setGoalView(null)
  }

  const resetConversationRef = useRef(resetConversation)
  useEffect(() => {
    resetConversationRef.current = resetConversation
  })

  /**
   * Starts a new chat if this view still shows a conversation that was just
   * deleted. Left open, it would come back with only the messages sent next.
   * The delete may be answered long after it was asked for, when the user has
   * opened another conversation, so this looks at what is shown now.
   */
  const leaveDeletedConversation = (id: string) => {
    if (openingConversationRef.current !== undefined) {
      if (
        openingConversationRef.current === id ||
        conversationIdRef.current === id
      ) {
        deletedWhileOpeningRef.current.add(id)
      }
      return
    }
    if (conversationIdRef.current !== id) return
    resetConversationRef.current()
  }

  const leaveDeletedConversationRef = useRef(leaveDeletedConversation)
  useEffect(() => {
    leaveDeletedConversationRef.current = leaveDeletedConversation
  })

  // The delete may have been asked for in another tab, window or the full-page
  // chat, so every view listens for it.
  useEffect(() => {
    const unwatch = deletedConversationStorage.watch((event) => {
      if (event) leaveDeletedConversationRef.current(event.conversationId)
    })
    return () => unwatch()
  }, [])

  return {
    accessMode,
    setAccessMode,
    memoryEnabled,
    setMemoryEnabled,
    acpModelId,
    handleAcpModelChange,
    messages,
    sendMessage,
    status: isCheckingRetry ? ('submitted' as const) : status,
    stop,
    providers,
    selectedProvider,
    isLoading: isLoadingProviders || isLoadingAgentUrl,
    hasAnyTarget,
    isSettled,
    sendBlocked,
    canSend,
    isSyncing: !isIntegrationsSynced,
    isIncognito,
    isRestoringConversation,
    restoreError,
    lostTarget,
    retryRestoreConversation: () => {
      setRestoredConversationId(null)
      setRestoreAttempt((value) => value + 1)
    },
    agentUrlError,
    chatError: isCheckingRetry ? undefined : chatError,
    isUnanswered,
    retryLastTurn,
    handleSelectProvider,
    getActionForMessage,
    resetConversation,
    leaveDeletedConversation,
    steerMessage,
    reviseSteerMessage,
    pendingSteers,
    resumeGoal,
    openConversation,
    branchFromMessage,
    editAndResend,
    replayTurn,
    goal,
    refreshGoal,
    setConversationGoal,
    conversationId,
  }
}
