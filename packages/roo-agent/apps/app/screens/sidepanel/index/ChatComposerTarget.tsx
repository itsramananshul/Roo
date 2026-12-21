import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { useRef, useState } from 'react'
import { ChatProviderOptions } from '@/components/chat/ChatProviderSelector'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { browserLookStorage } from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { type ChatHeaderProps, HeaderProviderIcon } from './ChatHeader'
import { ChatModelSelector } from './ChatModelSelector'

export function ChatComposerTarget({
  providers,
  selectedProvider,
  onSelectProvider,
  acpModel,
}: Pick<
  ChatHeaderProps,
  'providers' | 'selectedProvider' | 'onSelectProvider' | 'acpModel'
>) {
  const [look] = useStoredValue(browserLookStorage, 'new')
  const [open, setOpen] = useState(false)
  const [showProviders, setShowProviders] = useState(false)
  const agentOption = useRef<HTMLButtonElement>(null)
  const modelLabel = acpModel?.modelId ?? selectedProvider?.modelLabel
  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (next) setShowProviders(false)
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="roo-composer-pill roo-chat-target-pill"
          aria-label="Choose agent and model"
        >
          <HeaderProviderIcon
            provider={selectedProvider}
            useClaudeMark={look === 'new'}
          />
          <span className="truncate">
            {selectedProvider?.name ?? 'Choose agent'}
            {selectedProvider && modelLabel ? ` · ${modelLabel}` : ''}
          </span>
          <ChevronDown className="size-3 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        aria-label="Agent and model"
        className="roo-v13-popover w-[min(270px,calc(100vw-24px))] rounded-[11px] p-1.5"
      >
        {acpModel && !showProviders ? (
          <>
            <button
              ref={agentOption}
              type="button"
              className="roo-context-row roo-v13-chat-choice"
              aria-label="Choose agent or provider"
              onClick={() => setShowProviders(true)}
            >
              <span className="shrink-0">Agent / CLI</span>
              <span className="ms-auto truncate text-muted-foreground">
                {selectedProvider?.name}
              </span>
              <ChevronRight className="size-3.5" />
            </button>
            <ChatModelSelector {...acpModel} side="top" composerOption />
          </>
        ) : (
          <>
            {acpModel && (
              <button
                type="button"
                className="roo-context-row roo-v13-chat-choice"
                onClick={() => {
                  setShowProviders(false)
                  requestAnimationFrame(() => agentOption.current?.focus())
                }}
              >
                <ChevronLeft className="size-3.5" />
                Agent and model
              </button>
            )}
            <ChatProviderOptions
              providers={providers}
              selectedProvider={selectedProvider}
              onSelectProvider={onSelectProvider}
              onDismiss={() => changeOpen(false)}
              autoFocus={showProviders}
            />
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
