import { ChevronDown, Cpu, Search } from 'lucide-react'
import type { FC, KeyboardEvent } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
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
import { filterModels } from './model-search'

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
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const focusSearchPending = useRef(false)
  // The agent's configured default arrives as a model id (or the literal
  // "Agent default"), not a display name.
  const defaultModelId =
    defaultLabel && defaultLabel !== 'Agent default' ? defaultLabel : undefined
  const { data, isLoading, error } = useAcpAgentModels(agentId, open)

  const models = data?.models ?? []
  const shownModels = useMemo(
    () => filterModels(data?.models ?? [], query),
    [data?.models, query],
  )
  const searching = query.trim().length > 0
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
  const firstShownValue = searching ? shownModels[0]?.id : 'default'

  const modelCount = models.length
  useEffect(() => {
    if (!open || !focusSearchPending.current || modelCount === 0) return
    const input = inputRef.current
    if (!input) return
    focusSearchPending.current = false
    input.focus()
  }, [open, modelCount])

  const menuItems = () => {
    const content = inputRef.current?.closest(
      '[data-slot="dropdown-menu-content"]',
    )
    return content
      ? [...content.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      : []
  }

  const returnToSearch = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowUp') return
    event.preventDefault()
    event.stopPropagation()
    inputRef.current?.focus()
  }

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        focusSearchPending.current = next
        if (!next) setQuery('')
      }}
    >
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
      <DropdownMenuContent
        align="start"
        className="w-64"
        onOpenAutoFocus={(event) => {
          if (!inputRef.current) return
          event.preventDefault()
          focusSearchPending.current = false
          inputRef.current.focus()
        }}
      >
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        {models.length > 0 && (
          <div className="relative px-1 pb-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-[calc(50%+2px)] text-muted-foreground" />
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') return
                event.stopPropagation()
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  menuItems()[0]?.focus()
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  if (!searching) return
                  menuItems()[0]?.click()
                }
              }}
              placeholder="Search models"
              aria-label="Search models"
              className="h-8 w-full rounded-md border border-border bg-transparent pr-2 pl-7 text-[13px] outline-none placeholder:text-muted-foreground focus:border-[var(--accent-orange)]/50"
            />
          </div>
        )}
        {isLoading ? (
          <DropdownMenuItem disabled>Loading models…</DropdownMenuItem>
        ) : error ? (
          <DropdownMenuItem disabled>Couldn’t load models</DropdownMenuItem>
        ) : (
          <DropdownMenuRadioGroup
            className="max-h-[min(60vh,420px)] overflow-y-auto"
            value={modelId ?? 'default'}
            onValueChange={(value) =>
              onModelChange(value === 'default' ? undefined : value)
            }
          >
            {!searching && (
              <DropdownMenuRadioItem
                value="default"
                className="items-start"
                onKeyDown={
                  firstShownValue === 'default' ? returnToSearch : undefined
                }
              >
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">Agent default</span>
                  <span className="text-muted-foreground text-xs">
                    {defaultLabel ?? 'Whatever the agent is saved with'}
                    {defaultUnlisted && ' (not in latest list)'}
                  </span>
                </div>
              </DropdownMenuRadioItem>
            )}
            {searching && shownModels.length === 0 && (
              <div className="px-2 py-1.5 text-muted-foreground text-xs">
                No models match “{query.trim()}”
              </div>
            )}
            {shownModels.map((model) => (
              <DropdownMenuRadioItem
                key={model.id}
                value={model.id}
                className="items-start"
                onKeyDown={
                  firstShownValue === model.id ? returnToSearch : undefined
                }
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
            {chosenUnlisted && modelId && !searching && (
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
