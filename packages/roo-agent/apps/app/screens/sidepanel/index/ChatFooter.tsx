import { AtSign, Brain, Folder, Grid2X2, Plus } from 'lucide-react'
import type { FC, FormEvent, ReactNode } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { AppSelector } from '@/components/elements/AppSelector'
import { WorkspaceSelector } from '@/components/elements/workspace-selector'
import { McpServerIcon } from '@/components/mcp/McpServerIcon'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { useMcpServers } from '@/lib/mcp/mcpServerStorage'
import {
  type SelectedTextData,
  selectedTextStorage,
} from '@/lib/selected-text/selectedTextStorage'
import {
  browserLookStorage,
  compactComposerStorage,
  tabMentionsStorage,
} from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { cn } from '@/lib/utils'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { useGetUserMCPIntegrations } from '@/modules/mcp/user-integrations.hooks'
import { useWorkspace } from '@/modules/workspace/workspace.hooks'
import { ChatAccessModeToggle } from './ChatAccessModeToggle'
import { ChatAttachedTabs } from './ChatAttachedTabs'
import {
  ChatInput,
  type ChatInputHandle,
  type PendingAttachment,
} from './ChatInput'
import { ChatSelectedText } from './ChatSelectedText'

export interface ChatFooterProps {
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
  onAddFiles?: (files: File[]) => void
  onRemoveAttachment?: (id: string) => void
  targetControl?: ReactNode
}

const FOOTER_PILL =
  'inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full bg-[#eef1ff] px-2.5 text-[12px] text-[#3a3d55] transition-colors hover:bg-[#e2e8ff] data-[state=open]:bg-[#e2e8ff] dark:bg-white/[0.08] dark:text-[#d4d6e2] dark:hover:bg-white/[0.12] dark:data-[state=open]:bg-white/[0.12]'

export const ChatFooter: FC<ChatFooterProps> = ({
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
  targetControl,
}) => {
  const [compact] = useStoredValue(compactComposerStorage, true)
  const [look] = useStoredValue(browserLookStorage, 'new')
  const [mentionsEnabled] = useStoredValue(tabMentionsStorage, true)
  const hintId = useId()
  const showHint = compact && look === 'new' && mentionsEnabled
  const [contextOpen, setContextOpen] = useState(false)
  const { selectedFolder } = useWorkspace()
  const { servers: mcpServers } = useMcpServers()
  const { data: userMCPIntegrations } = useGetUserMCPIntegrations()
  const chatInputRef = useRef<ChatInputHandle>(null)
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

  const contextClass = compact
    ? 'roo-context-row roo-v13-chat-choice'
    : FOOTER_PILL
  const attachedTabCount = attachedTabs.length
  const contextTabs = (
    <button
      type="button"
      onClick={() => {
        if (compact) {
          setContextOpen(false)
          requestAnimationFrame(() => chatInputRef.current?.openTabMention())
        } else {
          chatInputRef.current?.toggleTabMention()
        }
      }}
      data-tab-mention-trigger
      aria-expanded={isTabMentionOpen}
      aria-haspopup="dialog"
      className={contextClass}
      title="Attach tabs"
    >
      {compact ? <AtSign className="size-3.5" /> : <Plus className="size-3" />}
      <span>
        {attachedTabCount === 0
          ? 'Tabs'
          : `${attachedTabCount} ${attachedTabCount === 1 ? 'tab' : 'tabs'}`}
      </span>
    </button>
  )
  const apps = (
    <AppSelector side="top">
      <button type="button" className={contextClass} title="Connect apps">
        {compact && <Grid2X2 className="size-3.5" />}
        {!compact && connectedManagedServers.length > 0 && (
          <span className="flex items-center -space-x-1">
            {connectedManagedServers.slice(0, 3).map((server) => (
              <span
                key={server.id}
                className="rounded-full ring-2 ring-background"
              >
                <McpServerIcon
                  serverName={server.managedServerName ?? ''}
                  size={12}
                />
              </span>
            ))}
          </span>
        )}
        <span>Apps</span>
      </button>
    </AppSelector>
  )
  const memory = (
    <button
      type="button"
      onClick={onToggleMemory}
      aria-pressed={memoryEnabled}
      title={
        memoryEnabled
          ? 'Personal memory is on for this conversation'
          : 'Personal memory is off for this conversation'
      }
      className={cn(contextClass, !memoryEnabled && 'opacity-60')}
    >
      {compact && <Brain className="size-3.5" />}
      <span>Memory</span>
    </button>
  )
  const workspace = (
    <WorkspaceSelector side="top">
      <button
        type="button"
        className={cn(
          compact
            ? 'roo-context-row roo-v13-chat-choice'
            : 'relative shrink-0 cursor-pointer rounded-full p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted/60 hover:text-foreground',
          selectedFolder && 'text-[var(--accent-orange)]',
        )}
        title={
          selectedFolder
            ? `Workspace: ${selectedFolder.name}`
            : 'Select workspace folder'
        }
      >
        <Folder className="size-4" />
        <span className={compact ? undefined : 'sr-only'}>
          {selectedFolder ? `Workspace: ${selectedFolder.name}` : 'Workspace'}
        </span>
      </button>
    </WorkspaceSelector>
  )

  return (
    <footer
      className="roo-chat-footer relative px-3 pt-1 pb-3"
      data-tab-mention-open={isTabMentionOpen || undefined}
    >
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

      {showHint && (
        <p className="roo-v13-chat-hint" id={hintId}>
          Mention tabs to add context · Type @ to mention a tab
        </p>
      )}
      <div
        className={cn(
          'roo-glass rounded-[24px] px-3 pt-2 pb-2.5',
          compact && 'roo-compact-composer',
        )}
      >
        <ChatInput
          describedBy={showHint ? hintId : undefined}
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
          ref={chatInputRef}
          compact={compact}
          renderContext={(attachmentTools) => (
            <Popover open={contextOpen} onOpenChange={setContextOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="roo-context-trigger"
                  aria-label="Add context"
                  title="Add context"
                >
                  <Plus className="size-4" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                sideOffset={8}
                aria-label="Add context"
                className="roo-v13-popover z-50 w-[min(245px,calc(100vw-24px))] rounded-[11px] border border-border bg-popover p-1.5 shadow-lg"
              >
                <p className="px-2 py-1 font-semibold text-[13px]">
                  Add context
                </p>
                {contextTabs}
                {apps}
                {attachmentTools}
                {workspace}
                {memory}
              </PopoverContent>
            </Popover>
          )}
          toolbar={
            <>
              {!compact && contextTabs}
              {!compact && apps}
              {compact && targetControl}
              <ChatAccessModeToggle
                accessMode={accessMode}
                onAccessModeChange={onAccessModeChange}
                triggerClassName={cn(
                  FOOTER_PILL,
                  compact && 'roo-composer-pill',
                )}
              />
              {!compact && memory}
            </>
          }
          inlineTools={compact ? undefined : workspace}
        />
      </div>
    </footer>
  )
}
