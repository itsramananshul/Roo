import { ChevronDown, Cpu } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { useAcpAgentModels } from '@/modules/agents/agents.hooks'

export interface ChatModelSelectorProps {
  agentId: string
  /** The conversation's chosen model; undefined follows the agent default. */
  modelId?: string
  /** Label for the agent's saved default, when it names one. */
  defaultLabel?: string
  onModelChange: (modelId: string | undefined) => void
}

/**
 * Per-conversation model choice for a CLI agent. Models are read lazily when
 * the menu opens, so the panel costs nothing until someone looks.
 */
export const ChatModelSelector: FC<ChatModelSelectorProps> = ({
  agentId,
  modelId,
  defaultLabel,
  onModelChange,
}) => {
  const [open, setOpen] = useState(false)
  // The agent's saved default is a model id, not a display name. Fetch the
  // list whenever one is set so the trigger shows the model's name; the menu
  // alone is enough when there is nothing to resolve.
  const defaultModelId =
    defaultLabel && defaultLabel !== 'Agent default' ? defaultLabel : undefined
  const { data, isLoading, error } = useAcpAgentModels(
    agentId,
    open || modelId !== undefined || defaultModelId !== undefined,
  )

  const models = data?.models ?? []
  const activeModelId = modelId ?? defaultModelId
  const activeModelName = activeModelId
    ? models.find((model) => model.id === activeModelId)?.name
    : undefined
  const currentLabel = activeModelId
    ? (activeModelName ?? activeModelId)
    : 'Agent default'

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            'group inline-flex max-w-32 cursor-pointer items-center gap-1 rounded-lg border border-border px-1.5 py-0.5 text-foreground transition-colors hover:border-[var(--accent-orange)]/40 hover:bg-muted/50 data-[state=open]:border-[var(--accent-orange)]/50 data-[state=open]:bg-accent',
          )}
          title="Change model for this conversation"
        >
          <Cpu className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-[11px]">
            {currentLabel}
          </span>
          <ChevronDown className="h-2.5 w-2.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        {isLoading ? (
          <DropdownMenuItem disabled>Loading models…</DropdownMenuItem>
        ) : error ? (
          <DropdownMenuItem disabled>Couldn’t load models</DropdownMenuItem>
        ) : (
          <DropdownMenuRadioGroup
            value={modelId ?? 'default'}
            onValueChange={(value) =>
              onModelChange(value === 'default' ? undefined : value)
            }
          >
            <DropdownMenuRadioItem value="default" className="items-start">
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">Agent default</span>
                <span className="text-muted-foreground text-xs">
                  {defaultLabel ?? 'Whatever the agent is saved with'}
                </span>
              </div>
            </DropdownMenuRadioItem>
            {models.map((model) => (
              <DropdownMenuRadioItem
                key={model.id}
                value={model.id}
                className="items-start"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">{model.name ?? model.id}</span>
                  {model.description && (
                    <span className="text-muted-foreground text-xs">
                      {model.description}
                    </span>
                  )}
                </div>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
