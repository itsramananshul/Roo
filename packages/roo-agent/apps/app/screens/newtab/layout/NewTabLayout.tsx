import type { FC } from 'react'
import { Outlet, useLocation, useOutletContext } from 'react-router'
import type { HomeNavigation } from '@/components/layout/SidebarLayout'
import { sanitizeAcpModelPreferences } from '@/modules/chat/acp-model-preference'
import { ChatSessionProvider } from '@/modules/chat/chat-session-context'
import { parseAccessMode } from '@/modules/chat/chat-types'
import { NewTabFocusGrid } from './NewTabFocusGrid'
import { shouldHideFocusGrid, shouldUseChatSession } from './route-utils'

export const NewTabLayout: FC = () => {
  const location = useLocation()
  const openNavigation = useOutletContext<HomeNavigation | null>()
  const hideGrid = shouldHideFocusGrid(location.pathname)
  const useChatSession = shouldUseChatSession(location.pathname)
  const content = (
    <>
      {!hideGrid && <NewTabFocusGrid />}
      <Outlet context={openNavigation} />
    </>
  )

  if (!useChatSession) return content

  // Each history selection gets its own SDK session and composer. A late
  // stream or restore from the previous selection cannot replace this view.
  const params = new URLSearchParams(location.search)
  const conversationId = params.get('conversationId')
  return (
    <ChatSessionProvider
      key={conversationId ?? 'new'}
      origin="newtab"
      initialAcpModelPreferences={sanitizeAcpModelPreferences(
        location.state?.acpModelPreferences,
      )}
      initialAccessMode={parseAccessMode(params.get('access'))}
    >
      {content}
    </ChatSessionProvider>
  )
}
