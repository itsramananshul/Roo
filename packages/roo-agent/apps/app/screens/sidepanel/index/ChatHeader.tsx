import { Bot, ChevronDown, History, Plus } from 'lucide-react'
import type { FC } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { BRAND_MARKS } from '@/components/agents/agent-brand-marks'
import { ChatProviderSelector } from '@/components/chat/ChatProviderSelector'
import type { Provider } from '@/components/chat/chatComponentTypes'
import { UpdateAvailableBadge } from '@/components/updates/UpdateAvailableBadge'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { ProviderType } from '@/lib/llm-providers/types'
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
  className,
  acpModel,
}) => {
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
        'group/header relative flex flex-wrap items-center justify-between gap-y-1.5 px-3 py-2.5',
        className,
      )}
    >
      {/* Room for a readable name, or for two with an agent and its model.
          The buttons wrap to the next line when that room is not left. */}
      <div
        className={cn(
          'flex min-w-[6.5rem] flex-1 items-center gap-1.5 max-[280px]:group-has-[[data-update-badge]]/header:pr-1.5',
          acpModel &&
            'min-w-[min(100%,11.75rem)] group-has-[[data-update-badge]]/header:min-w-[min(100%,18rem)] group-has-[[data-update-badge]]/header:pr-1.5 max-[280px]:[&>button>svg:last-child]:hidden max-[280px]:[&>button]:px-2',
        )}
      >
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
      </div>

      <UpdateAvailableBadge />
      <div className="ml-auto flex shrink-0 items-center gap-1.5 [a+&]:pl-2.5 max-[280px]:[a+&]:pl-1.5">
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

        <ChatSearchButton />
        <HeaderOverflowMenu showTimeline={!isHistoryPage} />
      </div>
    </header>
  )
}

function HeaderProviderIcon({ provider }: { provider: Provider | null }) {
  if (!provider) return <Bot className="h-3.5 w-3.5 shrink-0" />
  if (provider.kind === 'acp') {
    const Mark = BRAND_MARKS[provider.brandKey ?? '']
    return Mark ? (
      <Mark className="h-3.5 w-3.5 shrink-0" />
    ) : (
      <Bot className="h-3.5 w-3.5 shrink-0" />
    )
  }
  return (
    <ProviderIcon
      type={provider.type as ProviderType}
      size={14}
      className="shrink-0"
    />
  )
}
