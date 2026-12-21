import {
  ArrowRight,
  ArrowUp,
  Bot,
  ChevronDown,
  FileText,
  Folder,
  Layers,
  Loader2,
  Paperclip,
  Square,
  X,
} from 'lucide-react'
import {
  type DragEvent,
  type FC,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { BRAND_MARKS } from '@/components/agents/agent-brand-marks'
import { ChatProviderSelector } from '@/components/chat/ChatProviderSelector'
import type { Provider } from '@/components/chat/chatComponentTypes'
import { AppSelector } from '@/components/elements/AppSelector'
import { TabPickerPopover } from '@/components/elements/tab-picker-popover'
import { WorkspaceSelector } from '@/components/elements/workspace-selector'
import { McpServerIcon } from '@/components/mcp/McpServerIcon'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import {
  attachmentSendError,
  createAttachmentStager,
  type StagedAttachment,
} from '@/lib/attachments'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { ProviderType } from '@/lib/llm-providers/types'
import { useMcpServers } from '@/lib/mcp/mcpServerStorage'
import { cn } from '@/lib/utils'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { useGetUserMCPIntegrations } from '@/modules/mcp/user-integrations.hooks'
import { useWorkspace } from '@/modules/workspace/workspace.hooks'
import { ChatAccessModeToggle } from '@/screens/sidepanel/index/ChatAccessModeToggle'
import {
  ChatModelSelector,
  type ChatModelSelectorProps,
} from '@/screens/sidepanel/index/ChatModelSelector'

export interface ConversationInputSendInput {
  text: string
  attachments: StagedAttachment[]
  selectedTabs: chrome.tabs.Tab[]
}

export interface ConversationInputProps {
  /** Returning false means nothing was sent: the draft stays in the box. */
  onSend: (input: ConversationInputSendInput) => boolean
  /**
   * Merged provider/agent picker shown only on the `home` variant. Lets the
   * composer target either an LLM provider (Roo, etc.) or a named agent.
   */
  providers?: Provider[]
  selectedProvider?: Provider | null
  onSelectProvider?: (provider: Provider) => void
  compactHome?: boolean
  v13Home?: boolean
  needsProvider?: boolean
  providerRequiredForSend?: boolean
  acpModel?: ChatModelSelectorProps
  streaming: boolean
  disabled?: boolean
  status?: string
  placeholder?: string
  attachmentsEnabled?: boolean
  variant?: 'home' | 'conversation'
  /**
   * When set, a Stop button surfaces while streaming. Click cancels the
   * active turn server-side via the chat-cancel endpoint. The home
   * composer omits this callback and has no Stop button.
   */
  onStop?: () => void
  /** Home only: access mode the new conversation starts in. */
  accessMode?: ChatAccessMode
  onAccessModeChange?: (mode: ChatAccessMode) => void
}

function InputActionButton({
  disabled,
  onClick,
  streaming,
  hasContent,
}: {
  disabled: boolean
  onClick: () => void
  streaming: boolean
  hasContent: boolean
}) {
  // Show the spinner while streaming only when there's nothing to
  // send — once the user types something, the icon flips back to the
  // paper-plane so it reads as "queue this message" instead of
  // "still working".
  const showSpinner = streaming && !hasContent
  return (
    <Button
      onClick={onClick}
      size="icon"
      disabled={disabled}
      title={streaming && hasContent ? 'Queue message' : undefined}
      className="h-10 w-10 flex-shrink-0 rounded-xl bg-primary text-primary-foreground hover:bg-primary/90"
    >
      {showSpinner ? (
        <Loader2 className="h-5 w-5 animate-spin" />
      ) : (
        <ArrowRight className="h-5 w-5" />
      )}
    </Button>
  )
}

function StopButton({ onStop }: { onStop: () => void }) {
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      onClick={onStop}
      title="Stop current turn — queued messages will start next."
      aria-label="Stop current turn"
      className="h-8 w-8 flex-shrink-0 rounded-lg bg-destructive/10 text-destructive transition-colors hover:bg-destructive/15 hover:text-destructive"
    >
      <Square className="h-3.5 w-3.5 fill-current" />
    </Button>
  )
}

/**
 * Calm-composer footer shared by both `/home` (`variant="home"`) and
 * the chat surface at `/home/agents/:agentId` (`variant="conversation"`).
 * Pill-shaped chips on an internal dashed divider, with a right-aligned
 * keyboard hint. The merged provider/agent picker is conditional via
 * `showAgentSelector`: home shows it as a filled pill on the left; the
 * chat surface hides it (the target is locked once you're in the
 * conversation).
 */
function CalmContextControls({
  providers,
  selectedProvider,
  onSelectProvider,
  selectedTabs,
  onToggleTab,
  showAgentSelector,
  onAttachClick,
  attachDisabled,
  attachmentsEnabled,
}: {
  providers?: Provider[]
  selectedProvider?: Provider | null
  onSelectProvider?: (provider: Provider) => void
  selectedTabs: chrome.tabs.Tab[]
  onToggleTab: (tab: chrome.tabs.Tab) => void
  showAgentSelector: boolean
  onAttachClick: () => void
  attachDisabled: boolean
  attachmentsEnabled: boolean
}) {
  const { selectedFolder } = useWorkspace()
  const { servers: mcpServers } = useMcpServers()
  const { data: userMCPIntegrations } = useGetUserMCPIntegrations()

  const connectedManagedServers = mcpServers.filter((server) => {
    if (server.type !== 'managed' || !server.managedServerName) return false
    return userMCPIntegrations?.integrations?.find(
      (integration) => integration.name === server.managedServerName,
    )?.is_authenticated
  })

  return (
    <div className="mx-3 flex items-center gap-1 border-border/60 border-t border-dashed py-2">
      {showAgentSelector &&
      providers &&
      selectedProvider &&
      onSelectProvider ? (
        <>
          <ChatProviderSelector
            providers={providers}
            selectedProvider={selectedProvider}
            onSelectProvider={onSelectProvider}
          >
            <button
              type="button"
              className={cn(
                'inline-flex h-6 max-w-[200px] items-center gap-1.5 rounded-full border border-border bg-accent/40 pr-2 pl-2.5 text-[11.5px] text-foreground transition-colors',
                'hover:border-border hover:bg-accent/70 data-[state=open]:border-border data-[state=open]:bg-accent/70',
              )}
            >
              <TargetPillIcon provider={selectedProvider} />
              <span className="truncate font-medium font-mono text-[11.5px] tracking-[-0.01em]">
                {selectedProvider.name}
              </span>
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
            </button>
          </ChatProviderSelector>
          <span
            aria-hidden="true"
            className="mx-1 inline-block h-3.5 w-px shrink-0 bg-border"
          />
        </>
      ) : null}
      <WorkspaceSelector>
        <button
          type="button"
          className="inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
        >
          <Folder className="size-3" />
          <span>Workspace</span>
          <span className="font-mono text-[10.5px] text-muted-foreground/70">
            {selectedFolder?.name ?? 'none'}
          </span>
        </button>
      </WorkspaceSelector>
      <TabPickerPopover
        variant="selector"
        selectedTabs={selectedTabs}
        onToggleTab={onToggleTab}
      >
        <button
          type="button"
          className={cn(
            'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] transition-colors data-[state=open]:bg-accent data-[state=open]:text-foreground',
            selectedTabs.length > 0
              ? 'bg-[var(--accent-orange)] text-white hover:bg-[var(--accent-orange)]/90'
              : 'text-muted-foreground hover:bg-accent hover:text-foreground',
          )}
        >
          <Layers className="size-3" />
          <span>Tabs</span>
          <span
            className={cn(
              'font-mono text-[10.5px]',
              selectedTabs.length > 0
                ? 'text-white/80'
                : 'text-muted-foreground/70',
            )}
          >
            {selectedTabs.length}
          </span>
        </button>
      </TabPickerPopover>
      <button
        type="button"
        onClick={onAttachClick}
        disabled={attachDisabled || !attachmentsEnabled}
        title="Attach files"
        className="inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Paperclip className="size-3" />
        <span>Attach</span>
      </button>
      <AppSelector side="bottom">
        <button
          type="button"
          className="inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
        >
          {connectedManagedServers.length > 0 ? (
            <span className="flex items-center -space-x-1.5">
              {connectedManagedServers.slice(0, 4).map((server) => (
                <span key={server.id} className="rounded-full ring-2 ring-card">
                  <McpServerIcon
                    serverName={server.managedServerName ?? ''}
                    size={12}
                  />
                </span>
              ))}
            </span>
          ) : (
            <FileText className="size-3" />
          )}
          <span>Apps</span>
          <ChevronDown className="size-3" />
        </button>
      </AppSelector>
      <div className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground/70">
        <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-accent/30 px-1 font-mono text-[10px] text-muted-foreground">
          ↵
        </kbd>
        <span>to run</span>
        <span className="text-muted-foreground/40">·</span>
        <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-accent/30 px-1 font-mono text-[10px] text-muted-foreground">
          ⇧
        </kbd>
        <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-accent/30 px-1 font-mono text-[10px] text-muted-foreground">
          ↵
        </kbd>
        <span>new line</span>
      </div>
    </div>
  )
}

const HOME_PILL =
  'inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-full bg-[#eef1ff] px-3 text-[13px] text-[#3a3d55] transition-colors hover:bg-[#e2e8ff] disabled:cursor-not-allowed disabled:opacity-50 data-[state=open]:bg-[#e2e8ff] dark:bg-white/[0.07] dark:text-[#c9cdf0] dark:data-[state=open]:bg-white/[0.12] dark:hover:bg-white/[0.12]'

function HomeAgentPicker({
  providers,
  selectedProvider,
  onSelectProvider,
  compact,
  v13,
  needsProvider,
  providerRequiredForSend,
}: {
  providers?: Provider[]
  selectedProvider?: Provider | null
  onSelectProvider?: (provider: Provider) => void
  compact: boolean
  v13: boolean
  needsProvider: boolean
  providerRequiredForSend: boolean
}) {
  return providers && selectedProvider && onSelectProvider ? (
    <ChatProviderSelector
      providers={providers}
      selectedProvider={selectedProvider}
      onSelectProvider={onSelectProvider}
      side={compact ? 'top' : 'bottom'}
    >
      <button
        type="button"
        aria-label={`Choose agent or provider, ${selectedProvider.name}`}
        className={compact ? 'roo-home-picker provider-pill' : HOME_PILL}
      >
        <TargetPillIcon provider={selectedProvider} useClaudeMark={v13} />
        <span className="truncate">{selectedProvider.name}</span>
        {compact && (
          <ChevronDown className="size-[11px] shrink-0 text-muted-foreground" />
        )}
      </button>
    </ChatProviderSelector>
  ) : v13 && needsProvider ? (
    <a
      href="/app.html#/settings/ai"
      target="_blank"
      rel="noopener noreferrer"
      className="roo-home-picker"
      role={providerRequiredForSend ? 'alert' : undefined}
    >
      <BotInputIcon />
      <span>Connect a provider</span>
      <ChevronDown className="size-[11px] shrink-0 text-muted-foreground" />
    </a>
  ) : null
}

/**
 * Home composer controls: agent, tabs and access mode as soft pills, with the
 * other context pickers as icon pills, and a round send button on the right.
 */
function HomeComposerControls({
  providers,
  selectedProvider,
  onSelectProvider,
  selectedTabs,
  onToggleTab,
  accessMode,
  onAccessModeChange,
  onAttachClick,
  attachDisabled,
  attachmentsEnabled,
  sendButton,
  compact,
  v13,
  needsProvider,
  providerRequiredForSend,
  acpModel,
}: {
  providers?: Provider[]
  selectedProvider?: Provider | null
  onSelectProvider?: (provider: Provider) => void
  selectedTabs: chrome.tabs.Tab[]
  onToggleTab: (tab: chrome.tabs.Tab) => void
  accessMode?: ChatAccessMode
  onAccessModeChange?: (mode: ChatAccessMode) => void
  onAttachClick: () => void
  attachDisabled: boolean
  attachmentsEnabled: boolean
  sendButton: ReactNode
  compact: boolean
  v13: boolean
  needsProvider: boolean
  providerRequiredForSend: boolean
  acpModel?: ChatModelSelectorProps
}) {
  const { selectedFolder } = useWorkspace()
  const agent = (
    <HomeAgentPicker
      providers={providers}
      selectedProvider={selectedProvider}
      onSelectProvider={onSelectProvider}
      compact={compact}
      v13={v13}
      needsProvider={needsProvider}
      providerRequiredForSend={providerRequiredForSend}
    />
  )
  const extraContext = (
    <>
      {accessMode && onAccessModeChange ? (
        <ChatAccessModeToggle
          accessMode={accessMode}
          onAccessModeChange={onAccessModeChange}
          triggerClassName={HOME_PILL}
          side={compact ? 'top' : 'bottom'}
        />
      ) : null}
      <WorkspaceSelector side={compact ? 'top' : 'bottom'}>
        <button
          type="button"
          className={HOME_PILL}
          title={`Workspace: ${selectedFolder?.name ?? 'none'}`}
          aria-label="Workspace"
        >
          <Folder className="size-3.5" />
        </button>
      </WorkspaceSelector>
    </>
  )
  const apps = (
    <AppSelector side={compact ? 'top' : 'bottom'}>
      <button
        type="button"
        className={HOME_PILL}
        title="Apps"
        aria-label="Apps"
      >
        <FileText className="size-3.5" />
      </button>
    </AppSelector>
  )
  return (
    <div
      className={
        compact
          ? v13
            ? 'roo-home-controls roo-v13-composer-tools'
            : 'roo-home-controls'
          : 'flex items-center gap-2.5 px-[22px] pt-1 pb-[14px]'
      }
    >
      {!compact && agent}
      <TabPickerPopover
        variant="selector"
        side={compact ? 'top' : 'bottom'}
        selectedTabs={selectedTabs}
        onToggleTab={onToggleTab}
      >
        <button type="button" className={HOME_PILL}>
          <span aria-hidden="true">＋</span>
          <span>
            {selectedTabs.length > 0
              ? `${selectedTabs.length} tab${selectedTabs.length === 1 ? '' : 's'}`
              : 'Add tabs'}
          </span>
        </button>
      </TabPickerPopover>
      {!v13 && extraContext}
      <button
        type="button"
        onClick={onAttachClick}
        disabled={attachDisabled || !attachmentsEnabled}
        title="Attach files"
        aria-label="Attach files"
        className={HOME_PILL}
      >
        <Paperclip className="size-3.5" />
        {compact && <span>Attach</span>}
      </button>
      {v13 ? (
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={HOME_PILL}
              aria-label="More context and permissions"
            >
              <span aria-hidden="true">···</span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="start"
            className="roo-v13-popover flex w-auto gap-1 p-1.5"
          >
            {extraContext}
            {apps}
          </PopoverContent>
        </Popover>
      ) : (
        apps
      )}
      {compact && (
        <div className="roo-home-selectors">
          {agent}
          {acpModel && selectedProvider && (
            <ChatModelSelector
              {...acpModel}
              side="top"
              icon={<TargetPillIcon provider={selectedProvider} />}
            />
          )}
          {selectedProvider?.kind === 'llm' && selectedProvider.modelLabel && (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="roo-home-picker"
                  aria-label={`Configured model, ${selectedProvider.modelLabel}`}
                >
                  <TargetPillIcon
                    provider={selectedProvider}
                    useClaudeMark={v13}
                  />
                  <span className="truncate">
                    {selectedProvider.modelLabel}
                  </span>
                  <ChevronDown className="size-[11px] shrink-0 text-muted-foreground" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="end"
                className="w-56 space-y-1 rounded-[11px] p-2 text-xs"
              >
                <p className="break-all px-1 font-semibold">
                  {selectedProvider.modelLabel}
                </p>
                <a
                  href="/app.html#/settings/ai"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Change model in provider settings
                </a>
              </PopoverContent>
            </Popover>
          )}
        </div>
      )}
      {!compact && <div className="ml-auto">{sendButton}</div>}
    </div>
  )
}

function HomeSendButton({
  disabled,
  onClick,
}: {
  disabled: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label="Send"
      className="grid size-[42px] place-items-center rounded-full bg-gradient-to-br from-[#3f48ee] to-[#38b4fb] text-white shadow-[0_6px_18px_rgba(52,102,246,0.4)] transition-opacity disabled:opacity-60 dark:shadow-none"
    >
      <ArrowUp className="size-5" />
    </button>
  )
}

function HomeShell({
  children,
  compact,
}: {
  children: ReactNode
  compact: boolean
}) {
  return (
    <div
      className={cn(
        'roo-glass overflow-hidden rounded-[28px] transition-[border-color,box-shadow] duration-150 focus-within:border-[#3466f6]/40',
        compact && 'roo-home-composer',
      )}
    >
      {children}
    </div>
  )
}

function ConversationShell({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-[1.35rem] border border-border/50 bg-background/95 shadow-[0_10px_30px_rgba(15,23,42,0.06)] backdrop-blur-md transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--accent-orange)]/40 focus-within:shadow-[0_0_0_4px_color-mix(in_oklch,var(--accent-orange)_15%,transparent),0_10px_30px_rgba(15,23,42,0.06)]">
      {children}
    </div>
  )
}

export const ConversationInput: FC<ConversationInputProps> = ({
  onSend,
  providers,
  selectedProvider,
  onSelectProvider,
  compactHome = false,
  v13Home = false,
  needsProvider = false,
  providerRequiredForSend = false,
  acpModel,
  streaming,
  disabled,
  placeholder,
  attachmentsEnabled = true,
  variant = 'conversation',
  onStop,
  accessMode,
  onAccessModeChange,
}) => {
  const [input, setInput] = useState('')
  const [selectedTabs, setSelectedTabs] = useState<chrome.tabs.Tab[]>([])
  const [isExpandedDraft, setIsExpandedDraft] = useState(false)
  const [attachments, setAttachmentsState] = useState<StagedAttachment[]>([])
  // The staged list also lives in a ref so overlapping adds (a paste during a
  // drop) are validated against each other, not the same stale render.
  const attachmentsRef = useRef<StagedAttachment[]>([])
  const setAttachments = (
    update:
      | StagedAttachment[]
      | ((previous: StagedAttachment[]) => StagedAttachment[]),
  ) => {
    const next =
      typeof update === 'function' ? update(attachmentsRef.current) : update
    attachmentsRef.current = next
    setAttachmentsState(next)
  }
  const [stager] = useState(() =>
    createAttachmentStager({
      current: () => attachmentsRef.current,
      commit: (next) => {
        attachmentsRef.current = next
        setAttachmentsState(next)
      },
    }),
  )
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const stagingCountRef = useRef(0)
  const [isStaging, setIsStaging] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const isConversation = variant === 'conversation'

  const stageFiles = async (files: File[]) => {
    if (files.length === 0) return
    if (!attachmentsEnabled) {
      setAttachmentError('Attachments are not supported for this agent yet.')
      return
    }
    stagingCountRef.current += 1
    setIsStaging(true)
    setAttachmentError(null)
    try {
      // Validated against the staged list (not a count): the 64 MB total and
      // duplicate checks need the files themselves.
      const result = await stager.add(files)
      if (result.errors.length > 0) {
        setAttachmentError(result.errors.map((e) => e.message).join(' \u2022 '))
      }
    } finally {
      stagingCountRef.current -= 1
      if (stagingCountRef.current === 0) setIsStaging(false)
    }
  }

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id))
    setAttachmentError(null)
  }

  useLayoutEffect(() => {
    const element = textareaRef.current
    if (!element) return

    const maxHeight = isConversation ? 176 : 168
    const collapsedHeight = isConversation ? 56 : 72
    element.style.height = '0px'
    const nextHeight = Math.min(element.scrollHeight, maxHeight)
    element.style.height = `${nextHeight}px`
    element.style.overflowY =
      element.scrollHeight > maxHeight ? 'auto' : 'hidden'
    setIsExpandedDraft(nextHeight > collapsedHeight)
  })

  useEffect(() => {
    if (attachmentsEnabled) return
    attachmentsRef.current = []
    setAttachmentsState([])
    setAttachmentError(null)
  }, [attachmentsEnabled])

  const toggleTab = (tab: chrome.tabs.Tab) => {
    setSelectedTabs((prev) => {
      const isSelected = prev.some((selected) => selected.id === tab.id)
      if (isSelected) {
        return prev.filter((selected) => selected.id !== tab.id)
      }
      return [...prev, tab]
    })
  }

  const hasContent = input.trim().length > 0 || attachments.length > 0
  // Queue-aware composers (the conversation panel passes `onStop`)
  // accept input while streaming — the parent decides whether the
  // submission opens a new turn or enqueues onto the active one.
  // Surfaces without a Stop hook (home) keep the legacy behaviour
  // and block input until the current turn finishes.
  const queueAware = Boolean(onStop)

  const handleSend = () => {
    const text = input.trim()
    if (disabled || isStaging) return
    if (streaming && !queueAware) return
    if (!text && attachments.length === 0) return
    // A send the server would refuse keeps the draft and says why.
    const refused = attachmentSendError(attachments)
    if (refused) {
      setAttachmentError(refused)
      return
    }
    if (onSend({ text, attachments, selectedTabs }) === false) return
    setInput('')
    setAttachments([])
    setSelectedTabs([])
    setAttachmentError(null)
  }

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items
    if (!items) return
    const files: File[] = []
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length > 0) {
      event.preventDefault()
      void stageFiles(files)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setIsDragOver(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0) {
      void stageFiles(files)
    }
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    setIsDragOver(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return
    }
    setIsDragOver(false)
  }

  const openFilePicker = () => {
    if (!attachmentsEnabled) {
      setAttachmentError('Attachments are not supported for this agent yet.')
      return
    }
    fileInputRef.current?.click()
  }

  const handleFileInputChange = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length > 0) void stageFiles(files)
  }

  const shell = variant === 'home' ? HomeShell : ConversationShell
  const Shell = shell
  const homeSendButton = (
    <HomeSendButton
      disabled={!hasContent || isStaging || !!disabled || streaming}
      onClick={handleSend}
    />
  )

  return (
    <Shell compact={compactHome}>
      <section
        // Drag/drop on a region isn't a click affordance — wrap the
        // composer in a labeled <section> so the a11y rule is satisfied
        // without misrepresenting the surface as interactive.
        aria-label="Message composer"
        className={cn('relative', isDragOver && 'ring-2 ring-primary/60')}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp,image/gif,text/*,application/json"
          className="hidden"
          onChange={handleFileInputChange}
        />
        {attachments.length > 0 || attachmentError ? (
          <AttachmentStrip
            attachments={attachments}
            onRemove={removeAttachment}
            error={attachmentError}
          />
        ) : null}
        <div
          className={cn(
            'flex gap-3',
            v13Home
              ? 'roo-v13-prompt-row'
              : variant === 'home'
                ? 'px-[22px] pt-4 pb-1'
                : 'px-4 py-3',
            isExpandedDraft ? 'items-end' : 'items-center',
          )}
        >
          {v13Home ? (
            <span className="roo-v13-prompt-mark" aria-hidden="true">
              <TargetPillIcon
                provider={selectedProvider ?? undefined}
                useClaudeMark
              />
            </span>
          ) : variant === 'home' ? null : (
            <BotInputIcon provider={selectedProvider} />
          )}
          {/* min-w-0: a long word must wrap in the box, not widen the row
              and push the send button around. */}
          <div className="min-w-0 flex-1">
            <Textarea
              ref={textareaRef}
              value={input}
              onChange={(event) => setInput(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  // Enter that confirms an IME candidate is not a send.
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault()
                  handleSend()
                }
              }}
              onPaste={handlePaste}
              rows={1}
              placeholder={
                placeholder ?? `Message ${selectedProvider?.name ?? 'agent'}...`
              }
              disabled={disabled}
              className={cn(
                'resize-none border-none bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent',
                // Fixed sizing (the height is set from the content in code) and
                // wrapping anywhere, so text without spaces wraps instead of
                // scrolling sideways out of view.
                'field-sizing-fixed wrap-anywhere',
                variant === 'home'
                  ? 'min-h-[50px] py-1 text-[16px] leading-6 md:text-[16px]'
                  : 'min-h-[40px] py-2 text-[15px] leading-6',
                'placeholder:text-muted-foreground/80',
              )}
            />
          </div>
          {variant === 'home' && compactHome && homeSendButton}
          {streaming && onStop ? <StopButton onStop={onStop} /> : null}
          {variant === 'home' ? null : (
            <InputActionButton
              disabled={
                !hasContent ||
                isStaging ||
                !!disabled ||
                (streaming && !queueAware)
              }
              onClick={handleSend}
              // Spinner stays the user-facing "agent is busy" hint; with the
              // queue active we still spin while a turn is in flight.
              streaming={streaming}
              hasContent={hasContent}
            />
          )}
        </div>
        {variant === 'home' ? (
          <HomeComposerControls
            providers={providers}
            selectedProvider={selectedProvider}
            onSelectProvider={onSelectProvider}
            selectedTabs={selectedTabs}
            onToggleTab={toggleTab}
            accessMode={accessMode}
            onAccessModeChange={onAccessModeChange}
            onAttachClick={openFilePicker}
            attachDisabled={attachments.length >= 10 || isStaging || !!disabled}
            attachmentsEnabled={attachmentsEnabled}
            compact={compactHome}
            v13={v13Home}
            needsProvider={needsProvider}
            providerRequiredForSend={providerRequiredForSend}
            acpModel={acpModel}
            sendButton={homeSendButton}
          />
        ) : (
          <CalmContextControls
            providers={providers}
            selectedProvider={selectedProvider}
            onSelectProvider={onSelectProvider}
            selectedTabs={selectedTabs}
            onToggleTab={toggleTab}
            showAgentSelector={false}
            onAttachClick={openFilePicker}
            attachDisabled={attachments.length >= 10 || isStaging || !!disabled}
            attachmentsEnabled={attachmentsEnabled}
          />
        )}
        {isDragOver ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[inherit] bg-background/80 font-medium text-foreground text-sm backdrop-blur-sm">
            Drop files to attach
          </div>
        ) : null}
      </section>
    </Shell>
  )
}

function AttachmentStrip({
  attachments,
  onRemove,
  error,
}: {
  attachments: StagedAttachment[]
  onRemove: (id: string) => void
  error: string | null
}) {
  return (
    <div className="border-border/40 border-b px-4 pt-3 pb-2">
      {attachments.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {attachments.map((attachment) => (
            <AttachmentChip
              key={attachment.id}
              attachment={attachment}
              onRemove={() => onRemove(attachment.id)}
            />
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="mt-2 text-destructive text-xs">{error}</div>
      ) : null}
    </div>
  )
}

function AttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: StagedAttachment
  onRemove: () => void
}) {
  if (attachment.kind === 'image' && attachment.dataUrl) {
    return (
      <div className="group relative size-16 overflow-hidden rounded-md border border-border/60">
        <img
          src={attachment.dataUrl}
          alt={attachment.name}
          className="size-full object-cover"
        />
        <button
          type="button"
          onClick={onRemove}
          className="absolute top-1 right-1 inline-flex size-5 items-center justify-center rounded-full bg-background/80 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100"
          aria-label={`Remove ${attachment.name}`}
        >
          <X className="size-3" />
        </button>
      </div>
    )
  }
  return (
    <div className="group flex max-w-[220px] items-center gap-2 rounded-md border border-border/60 bg-background/60 px-2 py-1.5">
      <FileText className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate text-xs">{attachment.name}</span>
      <button
        type="button"
        onClick={onRemove}
        className="ml-1 inline-flex size-4 items-center justify-center text-muted-foreground hover:text-foreground"
        aria-label={`Remove ${attachment.name}`}
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

function BotInputIcon({ provider }: { provider?: Provider | null }) {
  const AcpMark =
    provider?.kind === 'acp' ? BRAND_MARKS[provider.brandKey ?? ''] : undefined
  return (
    <div className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-lg bg-[var(--accent-orange)]/10 text-[var(--accent-orange)]">
      {AcpMark ? (
        <AcpMark className="h-5 w-5" />
      ) : provider && provider.kind === 'llm' ? (
        <ProviderIcon type={provider.type as ProviderType} size={18} />
      ) : (
        <Bot className="h-4 w-4" />
      )}
    </div>
  )
}

function TargetPillIcon({
  provider,
  useClaudeMark,
}: {
  provider?: Provider
  useClaudeMark?: boolean
}) {
  if (!provider) return <Bot className="size-3" />
  if (provider.kind === 'acp') {
    const Mark = BRAND_MARKS[provider.brandKey ?? '']
    return Mark ? <Mark className="size-3" /> : <Bot className="size-3" />
  }
  if (useClaudeMark && provider.type === 'anthropic') {
    const Mark = BRAND_MARKS.claude
    return <Mark className="size-3" />
  }
  return <ProviderIcon type={provider.type as ProviderType} size={12} />
}
