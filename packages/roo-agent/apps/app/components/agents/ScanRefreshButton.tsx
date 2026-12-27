import { RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { stopCommandEnter } from '@/components/ui/command'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { logError } from '@/lib/log-error'
import { cn } from '@/lib/utils'
import { formatScanRefreshSummary } from '@/modules/agents/scan-refresh.helpers'
import {
  type ScanRefreshPhase,
  useScanAndRefresh,
} from '@/modules/agents/scan-refresh.hooks'

const TOOLTIP = 'Find new agents and refresh models'

const PHASE_LABEL: Record<ScanRefreshPhase, string> = {
  idle: 'Scan & refresh',
  scanning: 'Scanning for agents…',
  refreshing: 'Refreshing models…',
}

export interface ScanRefreshButtonProps {
  /** `menu`: a compact row for the chat chooser; `button`: a settings button. */
  variant?: 'menu' | 'button'
  className?: string
}

/**
 * Finds newly installed CLI agents, adds them, and refreshes every agent's and
 * provider's model list, then reports the outcome in a toast. The label shows
 * which step is running.
 */
export const ScanRefreshButton: FC<ScanRefreshButtonProps> = ({
  variant = 'button',
  className,
}) => {
  const scanRefresh = useScanAndRefresh()
  const busy = scanRefresh.isPending

  const run = async () => {
    try {
      const summary = formatScanRefreshSummary(await scanRefresh.mutateAsync())
      const show = summary.tone === 'success' ? toast.success : toast.warning
      show(summary.title, { description: summary.description })
    } catch (error) {
      logError(error, { message: 'Scan & refresh failed' })
      toast.error('Scan & refresh failed', {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const icon = (
    <RefreshCw
      className={cn(
        variant === 'menu' ? 'h-3.5 w-3.5' : 'size-4',
        busy && 'animate-spin',
      )}
    />
  )
  const label = PHASE_LABEL[scanRefresh.phase]

  const trigger =
    variant === 'menu' ? (
      <button
        type="button"
        disabled={busy || !scanRefresh.ready}
        onKeyDown={stopCommandEnter}
        onClick={run}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-muted-foreground text-xs transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-70',
          className,
        )}
        aria-label={TOOLTIP}
      >
        {icon}
        {label}
      </button>
    ) : (
      <Button
        variant="outline"
        disabled={busy || !scanRefresh.ready}
        onClick={run}
        className={className}
        aria-label={TOOLTIP}
      >
        {icon}
        {label}
      </Button>
    )

  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent>{TOOLTIP}</TooltipContent>
    </Tooltip>
  )
}
