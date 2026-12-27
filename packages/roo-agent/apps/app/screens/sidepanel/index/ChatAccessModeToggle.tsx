import { ChevronDown, Shield, ShieldCheck, ShieldHalf } from 'lucide-react'
import type { FC } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import type { ChatAccessMode } from '@/modules/chat/chat-types'

/**
 * How much the agent may do on its own, chosen per conversation. There are no
 * per-action prompts in any mode; the mode is the whole permission model.
 */
const ACCESS_MODES: Array<{
  value: ChatAccessMode
  label: string
  description: string
  icon: typeof Shield
}> = [
  {
    value: 'full',
    label: 'Full access',
    description: 'Acts on pages and files without asking',
    icon: ShieldCheck,
  },
  {
    value: 'auto',
    label: 'Auto',
    description:
      'Asks before it sends, buys or deletes; leaves your files and shell alone',
    icon: ShieldHalf,
  },
  {
    value: 'manual',
    label: 'Manual',
    description: 'Acts only when you explicitly order it',
    icon: Shield,
  },
]

export interface ChatAccessModeToggleProps {
  accessMode: ChatAccessMode
  onAccessModeChange: (mode: ChatAccessMode) => void
  /** Replaces the default trigger styling (the home composer uses its own pills). */
  triggerClassName?: string
  side?: 'top' | 'bottom'
}

export const ChatAccessModeToggle: FC<ChatAccessModeToggleProps> = ({
  accessMode,
  onAccessModeChange,
  triggerClassName,
  side = 'top',
}) => {
  const current =
    ACCESS_MODES.find((mode) => mode.value === accessMode) ?? ACCESS_MODES[0]
  const Icon = current.icon

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={
            triggerClassName ??
            cn(
              'group flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 font-medium text-[11px] transition-all',
              accessMode === 'full'
                ? 'border-[var(--accent-orange)]/30 bg-[var(--accent-orange)]/10 text-[var(--accent-orange)]'
                : 'border-border/50 bg-muted text-muted-foreground hover:text-foreground',
            )
          }
          title="Agent access mode"
        >
          <Icon className="h-3 w-3" />
          <span>{current.label}</span>
          <ChevronDown className="h-2.5 w-2.5 opacity-70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align="start" className="w-56">
        <DropdownMenuLabel>Access mode</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={accessMode}
          onValueChange={(value) => onAccessModeChange(value as ChatAccessMode)}
        >
          {ACCESS_MODES.map((mode) => (
            <DropdownMenuRadioItem
              key={mode.value}
              value={mode.value}
              className="items-start"
            >
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">{mode.label}</span>
                <span className="text-muted-foreground text-xs">
                  {mode.description}
                </span>
              </div>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
