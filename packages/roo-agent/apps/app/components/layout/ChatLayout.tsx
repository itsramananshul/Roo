import type { FC } from 'react'
import { Outlet } from 'react-router'
import {
  ChatSessionProvider,
  useChatSessionContext,
} from '@/modules/chat/chat-session-context'
import { ChatHeader } from '@/screens/sidepanel/index/ChatHeader'
import { RooBackdrop } from './RooBackdrop'

const ChatLayoutContent: FC = () => {
  const {
    providers,
    selectedProvider,
    handleSelectProvider,
    resetConversation,
    messages,
    isLoading,
    isSettled,
    hasAnyTarget,
    acpModelId,
    handleAcpModelChange,
  } = useChatSessionContext()

  // Only the loading case spins. Having nothing connected is a settled answer,
  // not a pending one, and the panel has to say so rather than spin forever.
  if (isLoading || (!selectedProvider && !(isSettled && !hasAnyTarget))) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-background">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
      </div>
    )
  }

  return (
    <div className="relative mx-auto flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
      <RooBackdrop variant="panel" />
      <ChatHeader
        selectedProvider={selectedProvider ?? null}
        onSelectProvider={handleSelectProvider}
        providers={providers}
        onNewConversation={resetConversation}
        sidePanel
        hasMessages={messages.length > 0}
        acpModel={
          selectedProvider?.kind === 'acp' && selectedProvider.agentId
            ? {
                agentId: selectedProvider.agentId,
                modelId: acpModelId,
                defaultLabel: selectedProvider.modelLabel,
                onModelChange: handleAcpModelChange,
              }
            : undefined
        }
      />
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <Outlet />
      </div>
    </div>
  )
}

export const ChatLayout: FC = () => {
  return (
    <ChatSessionProvider>
      <ChatLayoutContent />
    </ChatSessionProvider>
  )
}
