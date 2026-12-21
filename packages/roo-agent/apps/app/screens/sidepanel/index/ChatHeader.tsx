import { Bot, ChevronDown, History, Plus, X } from 'lucide-react'
import type { FC } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import PandaFace from '@/assets/roo_panda_face.png'
import { BRAND_MARKS } from '@/components/agents/agent-brand-marks'
import { ChatProviderSelector } from '@/components/chat/ChatProviderSelector'
import type { Provider } from '@/components/chat/chatComponentTypes'
import { UpdateAvailableBadge } from '@/components/updates/UpdateAvailableBadge'
import { panelTabIdFromUrl } from '@/lib/browser/panelTab'
import { closeSidePanel } from '@/lib/browser/toggleSidePanel'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { ProviderType } from '@/lib/llm-providers/types'
import { logError } from '@/lib/log-error'
import {
  browserLookStorage,
  compactComposerStorage,
} from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { cn } from '@/lib/utils'
import { ChatModelSelector } from './ChatModelSelector'
import { ChatSearchButton } from './ChatSearchDialog'
import { HeaderOverflowMenu } from './HeaderOverflowMenu'
import {
  HEADER_PILL_CHEVRON_CLASS,
  HEADER_PILL_CLASS,
  HEADER_PILL_LABEL_CLASS,
} from './header-pill'

export interface ChatHeaderProps {
  /** Null while nothing is connected. The header still renders, saying so. */
  selectedProvider: Provider | null
  providers: Provider[]
  onSelectProvider: (provider: Provider) => void
  onNewConversation: () => void
  hasMessages: boolean
  hideHistory?: boolean
  sidePanel?: boolean
  /** Lets the full-page chat opt into spacing without changing the sidepanel. */
  className?: string
  /**
   * The conversation's model choice, present only when the selected target is
   * a CLI agent. Omitted entirely for LLM providers, whose model is fixed by
   * their configuration.
   */
  acpModel?: {
    agentId: string
    modelId?: string
    defaultLabel?: string
    onModelChange: (modelId: string | undefined) => void
  }
}

export const ChatHeader: FC<ChatHeaderProps> = ({
  selectedProvider,
  providers,
  onSelectProvider,
  onNewConversation,
  hideHistory,
  sidePanel,
  className,
  acpModel,
}) => {
  const [compactComposer] = useStoredValue(compactComposerStorage, true)
  const [look] = useStoredValue(browserLookStorage, 'new')
  const compact = sidePanel && compactComposer
  const showClose = sidePanel && (compactComposer || look === 'new')
  const location = useLocation()
  const navigate = useNavigate()
  const isHistoryPage = location.pathname === '/history'

  const handleNewConversationFromHistory = () => {
    onNewConversation()
    navigate('/')
  }

  return (
    <header
      className={cn(
        'relative flex items-center justify-between px-3 py-2.5',
        compact && 'roo-panel-header roo-v13-chat-header',
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {compact ? (
          <span className="roo-v13-chat-identity flex items-center gap-1.5 font-semibold text-[13px]">
            <img
              src={PandaFace}
              alt=""
              className="size-[19px] object-contain"
            />
            Roo
          </span>
        ) : (
          <ChatTargetControls
            {...{ providers, selectedProvider, onSelectProvider, acpModel }}
          />
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <UpdateAvailableBadge />
        {!isHistoryPage && (
          <button
            type="button"
            onClick={onNewConversation}
            className="roo-glass grid size-8 cursor-pointer place-items-center rounded-full text-foreground/80 shadow-none transition-colors hover:text-foreground"
            title="New conversation in this tab"
          >
            <Plus className="h-4 w-4" />
          </button>
        )}

        {!hideHistory &&
          (isHistoryPage ? (
            <button
              type="button"
              onClick={handleNewConversationFromHistory}
              className="roo-glass grid size-8 cursor-pointer place-items-center rounded-full text-foreground/80 shadow-none transition-colors hover:text-foreground"
              title="New conversation"
            >
              <Plus className="h-4 w-4" />
            </button>
          ) : (
            <Link
              to="/history"
              className="roo-glass grid size-8 cursor-pointer place-items-center rounded-full text-foreground/80 shadow-none transition-colors hover:text-foreground"
              title="Chat history"
            >
              <History className="h-4 w-4" />
            </Link>
          ))}

        {!compact && <ChatSearchButton />}
        <HeaderOverflowMenu showTimeline={!isHistoryPage} compact={compact} />
        {showClose && (
          <button
            type="button"
            aria-label="Close Roo chat"
            title="Close Roo chat"
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => {
              const tabId = panelTabIdFromUrl(window.location.href)
              if (!tabId) return
              void chrome.tabs
                .get(tabId)
                .then((tab) =>
                  closeSidePanel({ tabId, windowId: tab.windowId }),
                )
                .catch((error) =>
                  logError(error, { message: 'Could not close Roo chat' }),
                )
            }}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
    </header>
  )
}

export function ChatTargetControls({
  providers,
  selectedProvider,
  onSelectProvider,
  acpModel,
}: Pick<
  ChatHeaderProps,
  'providers' | 'selectedProvider' | 'onSelectProvider' | 'acpModel'
>) {
  return (
    <>
      {/* Provider Selector */}
      <ChatProviderSelector
        providers={providers}
        selectedProvider={selectedProvider}
        onSelectProvider={onSelectProvider}
      >
        {/* Same pill as the model selector, so the chevron stays inside. */}
        <button
          type="button"
          className={HEADER_PILL_CLASS}
          title={selectedProvider?.name ?? 'Change AI Provider'}
        >
          <HeaderProviderIcon provider={selectedProvider} />
          <span
            className={cn(
              HEADER_PILL_LABEL_CLASS,
              !selectedProvider && 'text-muted-foreground',
            )}
          >
            {selectedProvider?.name ?? 'No provider'}
          </span>
          <ChevronDown className={HEADER_PILL_CHEVRON_CLASS} />
        </button>
      </ChatProviderSelector>

      {acpModel && (
        <ChatModelSelector
          agentId={acpModel.agentId}
          modelId={acpModel.modelId}
          defaultLabel={acpModel.defaultLabel}
          onModelChange={acpModel.onModelChange}
        />
      )}
    </>
  )
}

export function HeaderProviderIcon({
  provider,
  useClaudeMark,
}: {
  provider: Provider | null
  useClaudeMark?: boolean
}) {
  if (!provider) return <Bot className="h-3.5 w-3.5 shrink-0" />
  if (provider.kind === 'acp') {
    const Mark = BRAND_MARKS[provider.brandKey ?? '']
    return Mark ? (
      <Mark className="h-3.5 w-3.5 shrink-0" />
    ) : (
      <Bot className="h-3.5 w-3.5 shrink-0" />
    )
  }
  if (useClaudeMark && provider.type === 'anthropic') {
    const Mark = BRAND_MARKS.claude
    return <Mark className="h-3 w-3 shrink-0" />
  }
  return (
    <ProviderIcon
      type={provider.type as ProviderType}
      size={14}
      className="shrink-0"
    />
  )
}
