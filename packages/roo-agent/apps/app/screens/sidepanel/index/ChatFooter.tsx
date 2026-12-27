import { Folder, Plus } from 'lucide-react'
import type { FC, FormEvent, Ref } from 'react'
import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import { AppSelector } from '@/components/elements/AppSelector'
import { WorkspaceSelector } from '@/components/elements/workspace-selector'
import { McpServerIcon } from '@/components/mcp/McpServerIcon'
import { useMcpServers } from '@/lib/mcp/mcpServerStorage'
import {
  type SelectedTextData,
  selectedTextStorage,
} from '@/lib/selected-text/selectedTextStorage'
import { cn } from '@/lib/utils'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { useGetUserMCPIntegrations } from '@/modules/mcp/user-integrations.hooks'
import { useWorkspace } from '@/modules/workspace/workspace.hooks'
import { attachedTabsLabel } from './Chat.helpers'
import { ChatAccessModeToggle } from './ChatAccessModeToggle'
import { ChatAttachedTabs } from './ChatAttachedTabs'
import {
  ChatInput,
  type ChatInputHandle,
  type PendingAttachment,
} from './ChatInput'
import { ChatSelectedText } from './ChatSelectedText'

export interface ChatFooterProps {
  /** The chat this composer writes to, or null while one is being opened. */
  chatId: string | null
  accessMode: ChatAccessMode
  onAccessModeChange: (mode: ChatAccessMode) => void
  memoryEnabled: boolean
  onToggleMemory: () => void
  input: string
  onInputChange: (value: string) => void
  onSubmit: (e: FormEvent) => void
  /** Sends the typed text and interrupts the running turn ("steer now"). */
  onSteerNow?: () => void
  status: 'streaming' | 'submitted' | 'ready' | 'error'
  onStop: () => void
  sendDisabled?: boolean
  attachedTabs: chrome.tabs.Tab[]
  onToggleTab: (tab: chrome.tabs.Tab) => void
  onRemoveTab: (tabId?: number) => void
  attachments?: PendingAttachment[]
  onAddFiles?: (files: File[]) => unknown
  onRemoveAttachment?: (id: string) => void
  onAttachmentError?: (message: string) => void
  /** Lets the owner put text in front of what is in the box. */
  composerRef?: Ref<Pick<ChatInputHandle, 'prepend'>>
}

const FOOTER_PILL =
  'inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full bg-[#eef1ff] px-2.5 text-[12px] text-[#3a3d55] transition-colors hover:bg-[#e2e8ff] data-[state=open]:bg-[#e2e8ff] dark:bg-white/[0.08] dark:text-[#d4d6e2] dark:hover:bg-white/[0.12] dark:data-[state=open]:bg-white/[0.12]'

export const ChatFooter: FC<ChatFooterProps> = ({
  chatId,
  accessMode,
  onAccessModeChange,
  memoryEnabled,
  onToggleMemory,
  input,
  onInputChange,
  onSubmit,
  onSteerNow,
  status,
  onStop,
  sendDisabled,
  attachedTabs,
  onToggleTab,
  onRemoveTab,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  onAttachmentError,
  composerRef,
}) => {
  const { selectedFolder } = useWorkspace()
  const { servers: mcpServers } = useMcpServers()
  const { data: userMCPIntegrations } = useGetUserMCPIntegrations()
  const chatInputRef = useRef<ChatInputHandle>(null)
  useImperativeHandle(
    composerRef,
    () => ({ prepend: (text) => chatInputRef.current?.prepend(text) }),
    [],
  )
  const [selectionMap, setSelectionMap] = useState<
    Record<string, SelectedTextData>
  >({})
  const [activeTabId, setActiveTabId] = useState<number | undefined>()

  // Track active tab for tab-scoped selection display
  useEffect(() => {
    // onActivated fires for every window; this panel follows its own.
    let windowId: number | undefined
    chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
      windowId = tabs[0]?.windowId
      setActiveTabId(tabs[0]?.id)
    })
    const listener = (activeInfo: { tabId: number; windowId: number }) => {
      if (windowId !== undefined && activeInfo.windowId !== windowId) return
      setActiveTabId(activeInfo.tabId)
    }
    chrome.tabs.onActivated.addListener(listener)
    return () => chrome.tabs.onActivated.removeListener(listener)
  }, [])

  // Watch selected text storage (per-tab map)
  useEffect(() => {
    selectedTextStorage.getValue().then(setSelectionMap)
    const unwatch = selectedTextStorage.watch(setSelectionMap)
    return () => unwatch()
  }, [])

  const visibleSelectedText = activeTabId
    ? (selectionMap[String(activeTabId)] ?? null)
    : null
  const [isTabMentionOpen, setIsTabMentionOpen] = useState(false)

  useEffect(() => {
    const focusInput = () => {
      const active = document.activeElement
      const isInteractiveElementFocused =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        active instanceof HTMLButtonElement
      if (!isInteractiveElementFocused) {
        chatInputRef.current?.focus()
      }
    }

    if (document.hasFocus()) {
      focusInput()
    }

    window.addEventListener('focus', focusInput)
    return () => window.removeEventListener('focus', focusInput)
  }, [])

  const connectedManagedServers = mcpServers.filter((s) => {
    if (s.type !== 'managed' || !s.managedServerName) return false
    return userMCPIntegrations?.integrations?.find(
      (i) => i.name === s.managedServerName,
    )?.is_authenticated
  })

  return (
    <footer className="relative px-3 pt-1 pb-3">
      <ChatAttachedTabs tabs={attachedTabs} onRemoveTab={onRemoveTab} />
      {visibleSelectedText && (
        <ChatSelectedText
          selectedText={visibleSelectedText}
          onDismiss={() => {
            if (!activeTabId) return
            const key = String(activeTabId)
            selectedTextStorage.getValue().then((map) => {
              const { [key]: _, ...rest } = map
              selectedTextStorage.setValue(rest)
            })
          }}
        />
      )}

      <div className="roo-glass rounded-[24px] px-3 pt-2 pb-2.5">
        <ChatInput
          chatId={chatId}
          input={input}
          status={status}
          sendDisabled={sendDisabled}
          onInputChange={onInputChange}
          onSubmit={onSubmit}
          onSteerNow={onSteerNow}
          onStop={onStop}
          selectedTabs={attachedTabs}
          onToggleTab={onToggleTab}
          onTabMentionOpenChange={setIsTabMentionOpen}
          attachments={attachments}
          onAddFiles={onAddFiles}
          onRemoveAttachment={onRemoveAttachment}
          onAttachmentError={onAttachmentError}
          ref={chatInputRef}
          toolbar={
            <>
              <button
                type="button"
                onClick={() => chatInputRef.current?.toggleTabMention()}
                data-tab-mention-trigger
                data-state={isTabMentionOpen ? 'open' : 'closed'}
                aria-expanded={isTabMentionOpen}
                aria-haspopup="dialog"
                className={FOOTER_PILL}
                title="Attach tabs (@)"
              >
                <Plus className="h-3 w-3" />
                <span>{attachedTabsLabel(attachedTabs.length)}</span>
              </button>

              <AppSelector side="top">
                <button
                  type="button"
                  className={FOOTER_PILL}
                  title="Connect apps"
                >
                  {connectedManagedServers.length > 0 ? (
                    <span className="flex items-center -space-x-1">
                      {connectedManagedServers.slice(0, 3).map((s) => (
                        <span
                          key={s.id}
                          className="rounded-full ring-2 ring-background"
                        >
                          <McpServerIcon
                            serverName={s.managedServerName ?? ''}
                            size={12}
                          />
                        </span>
                      ))}
                    </span>
                  ) : null}
                  <span>Apps</span>
                </button>
              </AppSelector>

              <ChatAccessModeToggle
                accessMode={accessMode}
                onAccessModeChange={onAccessModeChange}
                triggerClassName={FOOTER_PILL}
              />

              <button
                type="button"
                onClick={onToggleMemory}
                aria-pressed={memoryEnabled}
                title={
                  memoryEnabled
                    ? 'Personal memory is on for this conversation'
                    : 'Personal memory is off for this conversation'
                }
                className={cn(FOOTER_PILL, !memoryEnabled && 'opacity-60')}
              >
                <span>Memory</span>
              </button>
            </>
          }
          inlineTools={
            <WorkspaceSelector side="top">
              <button
                type="button"
                className={cn(
                  'relative shrink-0 cursor-pointer rounded-full p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted/60 hover:text-foreground',
                  selectedFolder && 'text-[var(--accent-orange)]',
                )}
                title={
                  selectedFolder
                    ? `Workspace: ${selectedFolder.name}`
                    : 'Select workspace folder'
                }
              >
                <Folder className="h-4 w-4" />
                <span className="sr-only">
                  {selectedFolder
                    ? `Workspace: ${selectedFolder.name}`
                    : 'Select workspace folder'}
                </span>
              </button>
            </WorkspaceSelector>
          }
        />
      </div>
    </footer>
  )
}
