import { Bot, Check, Plus } from 'lucide-react'
import type { FC, PropsWithChildren } from 'react'
import { useState } from 'react'
import { BRAND_MARKS } from '@/components/agents/agent-brand-marks'
import { ScanRefreshButton } from '@/components/agents/ScanRefreshButton'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { ProviderIcon } from '@/lib/llm-providers/providerIcons'
import type { ProviderType } from '@/lib/llm-providers/types'
import { cn } from '@/lib/utils'
import { useProviderModelStatus } from '@/modules/agents/scan-refresh.hooks'
import {
  getProviderSearchValue,
  getProviderSubtitle,
  groupProviderOptions,
} from './ChatProviderSelector.helpers'
import type { Provider } from './chatComponentTypes'

export interface ChatProviderSelectorProps {
  providers: Provider[]
  side?: 'top' | 'bottom'
  /** Null while nothing is connected; the list is empty and Add Provider is the only action. */
  selectedProvider: Provider | null
  onSelectProvider: (provider: Provider) => void
}

export const ChatProviderSelector: FC<
  PropsWithChildren<ChatProviderSelectorProps>
> = ({
  children,
  providers,
  selectedProvider,
  onSelectProvider,
  side = 'bottom',
}) => {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        side={side}
        align={side === 'top' ? 'end' : 'start'}
        className={
          side === 'top'
            ? 'roo-v13-popover w-[min(310px,calc(100vw-24px))] rounded-[11px] p-1'
            : 'roo-v13-popover w-56 p-0'
        }
      >
        <ChatProviderOptions
          providers={providers}
          selectedProvider={selectedProvider}
          onSelectProvider={onSelectProvider}
          onDismiss={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  )
}

export function ChatProviderOptions({
  providers,
  selectedProvider,
  onSelectProvider,
  onDismiss,
  autoFocus,
}: Omit<ChatProviderSelectorProps, 'side'> & {
  onDismiss: () => void
  autoFocus?: boolean
}) {
  const groups = groupProviderOptions(providers)
  // A refresh never switches a provider's saved model; when the model left the
  // provider's latest list it stays selected and is marked instead.
  const { data: modelStatus } = useProviderModelStatus()
  const missingModelOf = (provider: Provider) =>
    modelStatus?.find(
      (item) =>
        item.providerId === provider.id && item.selectedModelListed === false,
    )?.selectedModelId ?? undefined

  return (
    <Command>
      <CommandInput
        autoFocus={autoFocus}
        placeholder="Search providers or agents..."
        className="h-8"
      />
      <CommandList>
        <CommandEmpty>No provider found</CommandEmpty>
        {groups.map((group) => (
          <CommandGroup key={group.key} heading={group.label}>
            {group.options.map((provider) => {
              const isSelected = selectedProvider?.id === provider.id
              const missingModel = missingModelOf(provider)
              const subtitle =
                getProviderSubtitle(provider) ??
                (missingModel
                  ? `${missingModel} (not in latest list)`
                  : undefined)
              return (
                <CommandItem
                  key={provider.id}
                  value={getProviderSearchValue(provider, group.label)}
                  onSelect={() => {
                    onSelectProvider(provider)
                    onDismiss()
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-1.5 py-1 transition-colors',
                    isSelected && 'bg-[var(--accent-orange)]/10',
                  )}
                >
                  <span className="text-muted-foreground">
                    <ProviderOptionIcon provider={provider} />
                  </span>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate text-xs">
                      {provider.name}
                    </span>
                    {subtitle && (
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {subtitle}
                      </span>
                    )}
                  </span>
                  {isSelected && (
                    <Check className="h-3 w-3 text-[var(--accent-orange)]" />
                  )}
                </CommandItem>
              )
            })}
          </CommandGroup>
        ))}
        <div className="border-border border-t p-1">
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-muted-foreground text-xs transition-colors hover:bg-accent hover:text-foreground"
            onClick={() => {
              window.open('/app.html#/settings/ai', '_blank')
              onDismiss()
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Provider
          </button>
          <ScanRefreshButton variant="menu" />
        </div>
      </CommandList>
    </Command>
  )
}

function ProviderOptionIcon({ provider }: { provider: Provider }) {
  if (provider.kind === 'acp') {
    const Mark = BRAND_MARKS[provider.brandKey ?? '']
    if (Mark) return <Mark className="h-4 w-4" />
    return <Bot size={16} />
  }
  return <ProviderIcon type={provider.type as ProviderType} size={16} />
}
