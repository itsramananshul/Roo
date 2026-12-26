import {
  createContext,
  type FC,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
} from 'react'
import { useSyncRemoteIntegrations } from '@/modules/mcp/sync-remote-integrations.hooks'
import type { ChatSessionOptions } from './chat-session.hooks'
import { useOwnSends } from './own-sends.hooks'

type ChatSessionContextValue = ReturnType<typeof useOwnSends>

const ChatSessionContext = createContext<ChatSessionContextValue | null>(null)
const LatestChatSessionContext =
  createContext<RefObject<ChatSessionContextValue> | null>(null)
const ChatIsWorkingContext = createContext(false)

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
  return (
    <ChatSessionContext.Provider value={session}>
      <LatestChatSessionContext.Provider value={latest}>
        <ChatIsWorkingContext.Provider
          value={
            session.status === 'streaming' || session.status === 'submitted'
          }
        >
          {children}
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

/** Whether the agent is working. Renders again only when that changes. */
export const useChatIsWorking = () => useContext(ChatIsWorkingContext)
