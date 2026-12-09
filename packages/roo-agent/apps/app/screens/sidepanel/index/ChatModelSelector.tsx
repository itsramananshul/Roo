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
import { useAcpAgentModels } from '@/modules/agents/agents.hooks'
import {
  HEADER_PILL_CHEVRON_CLASS,
  HEADER_PILL_CLASS,
  HEADER_PILL_LABEL_CLASS,
} from './header-pill'

export interface ChatModelSelectorProps {
  agentId: string
  /** The conversation's chosen model; undefined follows the agent default. */
  modelId?: string
  /** Label for the agent's saved default, when it names one. */
  defaultLabel?: string
  onModelChange: (modelId: string | undefined) => void
}

/**
 * Per-conversation model choice for a CLI agent.
 *
 * The model list is fetched only when the menu opens. On a cache miss the
 * server answers by spawning the agent's CLI to probe it, so fetching on every
 * panel mount (as an earlier version did whenever a model was set) started a
 * process per panel. Until the menu has been opened once in this session the
 * trigger shows the model id; afterwards the cached list supplies its name.
 */
export const ChatModelSelector: FC<ChatModelSelectorProps> = ({
  agentId,
  modelId,
  defaultLabel,
  onModelChange,
}) => {
  const [open, setOpen] = useState(false)
  // The agent's configured default arrives as a model id (or the literal
  // "Agent default"), not a display name.
  const defaultModelId =
    defaultLabel && defaultLabel !== 'Agent default' ? defaultLabel : undefined
  const { data, isLoading, error } = useAcpAgentModels(agentId, open)

  const models = data?.models ?? []
  const activeModelId = modelId ?? defaultModelId
  const activeModelName = activeModelId
    ? models.find((model) => model.id === activeModelId)?.name
    : undefined
  const currentLabel = activeModelId
    ? (activeModelName ?? activeModelId)
    : 'Agent default'
  // Sticky model rule: once a (refreshed) list is loaded, a chosen model that
  // is no longer in it stays selected and is marked, never swapped out.
  const isUnlisted = (id: string | undefined) =>
    Boolean(id) && models.length > 0 && !models.some((model) => model.id === id)
  const chosenUnlisted = isUnlisted(modelId)
  const defaultUnlisted = isUnlisted(defaultModelId)

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={HEADER_PILL_CLASS}
          title={
            isUnlisted(activeModelId)
              ? `${currentLabel} (not in latest list)`
              : 'Change model for this conversation'
          }
        >
          <Cpu className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className={HEADER_PILL_LABEL_CLASS}>{currentLabel}</span>
          <ChevronDown className={HEADER_PILL_CHEVRON_CLASS} />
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
                  {defaultUnlisted && ' (not in latest list)'}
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
            {chosenUnlisted && modelId && (
              <DropdownMenuRadioItem value={modelId} className="items-start">
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">{modelId}</span>
                  <span className="text-muted-foreground text-xs">
                    (not in latest list)
                  </span>
                </div>
              </DropdownMenuRadioItem>
            )}
          </DropdownMenuRadioGroup>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
