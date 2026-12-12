import { Keyboard } from 'lucide-react'
import type { FC } from 'react'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { sidebarItemClassName } from './nav-styles'

export interface SidebarUserFooterProps {
  expanded?: boolean
  onOpenShortcuts?: () => void
}

export const SidebarUserFooter: FC<SidebarUserFooterProps> = ({
  expanded = true,
  onOpenShortcuts,
}) => {
  // const signInButton = (
  //   <Button
  //     variant="outline"
  //     className="h-9 w-full justify-start gap-2 overflow-hidden whitespace-nowrap px-3"
  //     disabled
  //   >
  //     <LogIn className="size-4 shrink-0" />
  //     <span
  //       className={cn(
  //         'truncate transition-opacity duration-200',
  //         expanded ? 'opacity-100' : 'opacity-0',
  //       )}
  //     >
  //       Sign in to Roo
  //     </span>
  //   </Button>
  // )

  const shortcutsButton = (
    <Button
      variant="ghost"
      onClick={onOpenShortcuts}
      className={cn(
        sidebarItemClassName(false),
        'w-full justify-start font-normal text-muted-foreground',
      )}
    >
      <Keyboard className="size-[17px] shrink-0" strokeWidth={1.9} />
      <span
        className={cn(
          'truncate transition-opacity duration-200',
          expanded ? 'opacity-100' : 'opacity-0',
        )}
      >
        Shortcuts
      </span>
    </Button>
  )

  return (
    <TooltipProvider delayDuration={0}>
      <div className="mt-auto space-y-1 p-2">
        {expanded ? (
          shortcutsButton
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>{shortcutsButton}</TooltipTrigger>
            <TooltipContent side="right">Shortcuts</TooltipContent>
          </Tooltip>
        )}
      </div>
    </TooltipProvider>
  )
}
