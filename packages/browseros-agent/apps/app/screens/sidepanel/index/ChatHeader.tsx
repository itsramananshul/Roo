import {
  Bot,
  ChevronDown,
  Github,
  History,
  Plus,
  SettingsIcon,
} from 'lucide-react'
import type { FC } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { BRAND_MARKS } from '@/components/agents/agent-brand-marks'
import { ChatProviderSelector } from '@/components/chat/ChatProviderSelector'
import type { Provider } from '@/components/chat/chatComponentTypes'
import { ThemeToggle } from '@/components/elements/theme-toggle'
import { productRepositoryUrl } from '@/lib/constants/productUrls'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { ProviderType } from '@/lib/llm-providers/types'
import { cn } from '@/lib/utils'
import { ChatModelSelector } from './ChatModelSelector'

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
  hasMessages,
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
        'flex items-center justify-between border-border/40 border-b bg-background/80 px-3 py-2.5 backdrop-blur-md',
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {/* Provider Selector */}
        <ChatProviderSelector
          providers={providers}
          selectedProvider={selectedProvider}
          onSelectProvider={onSelectProvider}
        >
          <button
            type="button"
            className="group relative inline-flex min-w-0 max-w-36 cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2 py-1 text-foreground transition-colors hover:border-[var(--accent-orange)]/40 hover:bg-muted/50 data-[state=open]:border-[var(--accent-orange)]/50 data-[state=open]:bg-accent"
            title="Change AI Provider"
          >
            <HeaderProviderIcon provider={selectedProvider} />
            <span
              className={cn(
                'truncate font-medium text-sm',
                !selectedProvider && 'text-muted-foreground',
              )}
            >
              {selectedProvider?.name ?? 'No provider'}
            </span>
            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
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

      <div className="flex shrink-0 items-center gap-0.5">
        {!isHistoryPage && hasMessages && (
          <button
            type="button"
            onClick={onNewConversation}
            className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
            title="New conversation"
          >
            <Plus className="h-4 w-4" />
          </button>
        )}

        {!hideHistory &&
          (isHistoryPage ? (
            <button
              type="button"
              onClick={handleNewConversationFromHistory}
              className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              title="New conversation"
            >
              <Plus className="h-4 w-4" />
            </button>
          ) : (
            <Link
              to="/history"
              className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              title="Chat history"
            >
              <History className="h-4 w-4" />
            </Link>
          ))}

        <a
          href={productRepositoryUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          title="Star on Github"
        >
          <Github className="h-4 w-4" />
        </a>

        <a
          href="/app.html#/settings"
          target="_blank"
          rel="noopener noreferrer"
          className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          title="Settings"
        >
          <SettingsIcon className="h-4 w-4" />
        </a>

        <ThemeToggle
          className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          iconClassName="h-4 w-4"
        />
      </div>
    </header>
  )
}

function HeaderProviderIcon({ provider }: { provider: Provider | null }) {
  if (!provider) return <Bot className="h-4 w-4 shrink-0" />
  if (provider.kind === 'acp') {
    const Mark = BRAND_MARKS[provider.brandKey ?? '']
    return Mark ? (
      <Mark className="h-4 w-4 shrink-0" />
    ) : (
      <Bot className="h-4 w-4 shrink-0" />
    )
  }
  return <ProviderIcon type={provider.type as ProviderType} size={16} />
}
