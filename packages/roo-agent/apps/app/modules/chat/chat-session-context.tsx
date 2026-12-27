import {
  createContext,
  type FC,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { chatDictations } from '@/lib/voice/dictations'
import { useSyncRemoteIntegrations } from '@/modules/mcp/sync-remote-integrations.hooks'
import type { ChatSessionOptions } from './chat-session.hooks'
import { useOwnSends } from './own-sends.hooks'
import { PanelDraftKeeper } from './panel-draft'

type ChatSessionContextValue = ReturnType<typeof useOwnSends>

const ChatSessionContext = createContext<ChatSessionContextValue | null>(null)
const LatestChatSessionContext =
  createContext<RefObject<ChatSessionContextValue> | null>(null)
const ChatIsWorkingContext = createContext(false)
const PanelDraftContext = createContext<PanelDraftKeeper | null>(null)

export const ChatSessionProvider: FC<
  { children: ReactNode } & ChatSessionOptions
> = ({ children, ...options }) => {
  const { hasSynced } = useSyncRemoteIntegrations()
  const session = useOwnSends({
    ...options,
    isIntegrationsSynced: hasSynced,
  })
  const latest = useRef(session)
  useEffect(() => {
    latest.current = session
  }, [session])
  // These stay while the side panel shows the history, unlike the composer.
  const [draftKeeper] = useState(
    () => new PanelDraftKeeper(session.conversationId),
  )
  const openChat = session.isRestoringConversation
    ? null
    : session.conversationId
  useEffect(() => chatDictations.chatOpened(openChat), [openChat])
  useEffect(() => () => chatDictations.chatOpened(null), [])
  return (
    <ChatSessionContext.Provider value={session}>
      <LatestChatSessionContext.Provider value={latest}>
        <ChatIsWorkingContext.Provider
          value={
            session.status === 'streaming' || session.status === 'submitted'
          }
        >
          <PanelDraftContext.Provider value={draftKeeper}>
            {children}
          </PanelDraftContext.Provider>
        </ChatIsWorkingContext.Provider>
      </LatestChatSessionContext.Provider>
    </ChatSessionContext.Provider>
  )
}

export const useChatSessionContext = () => {
  const context = useContext(ChatSessionContext)
  if (!context) {
    throw new Error(
      'useChatSessionContext must be used within a ChatSessionProvider',
    )
  }
  return context
}

/**
 * The session for something done on a click, without rendering again each
 * time the session changes. The buttons under every message use it: the
 * session changes with every piece of a reply.
 */
export const useLatestChatSession = () => {
  const latest = useContext(LatestChatSessionContext)
  if (!latest) {
    throw new Error(
      'useLatestChatSession must be used within a ChatSessionProvider',
    )
  }
  return latest
}

/** What keeps the side panel's unsent message across a reload of its page. */
export const usePanelDraftKeeper = () => {
  const keeper = useContext(PanelDraftContext)
  if (!keeper) {
    throw new Error(
      'usePanelDraftKeeper must be used within a ChatSessionProvider',
    )
  }
  return keeper
}

/** Whether the agent is working. Renders again only when that changes. */
export const useChatIsWorking = () => useContext(ChatIsWorkingContext)
