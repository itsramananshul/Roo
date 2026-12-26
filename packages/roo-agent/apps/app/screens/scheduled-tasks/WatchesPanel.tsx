import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import {
  AlertTriangle,
  ChevronDown,
  Eye,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { type FC, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Switch } from '@/components/ui/switch'
import { logError } from '@/lib/log-error'
import type { PageWatch } from '@/modules/schedules/watches.api'
import {
  usePageWatchChecks,
  usePageWatches,
  usePageWatchMutations,
} from '@/modules/schedules/watches.hooks'
import { DiffView } from './DiffView'
import { NewWatchDialog } from './NewWatchDialog'

dayjs.extend(relativeTime)

function formatInterval(minutes: number): string {
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60)
    return days === 1 ? 'Daily' : `Every ${days} days`
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60
    return hours === 1 ? 'Hourly' : `Every ${hours} hours`
  }
  return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`
}

const fromNow = (epoch: number) => dayjs(epoch).fromNow()

const WatchHistory: FC<{ watchId: string; open: boolean }> = ({
  watchId,
  open,
}) => {
  const { data: checks = [], isLoading } = usePageWatchChecks(watchId, open)

  if (isLoading) {
    return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
  }
  if (checks.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        Not checked yet. The first check records how the page looks now.
      </p>
    )
  }
  return (
    <div className="space-y-3">
      {checks.map((check) => (
        <div key={check.id} className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-medium">
              {dayjs(check.checkedAt).format('MMM D, h:mm A')}
            </span>
            <span className="text-muted-foreground">
              {check.error
                ? 'Check failed'
                : check.changed
                  ? 'Changed'
                  : 'Started watching'}
            </span>
          </div>
          {check.error && (
            <p className="text-destructive text-xs">{check.error}</p>
          )}
          {check.changed && check.diff !== null && (
            <DiffView diff={check.diff} emptyLabel="Changed." />
          )}
        </div>
      ))}
    </div>
  )
}

const WatchCard: FC<{
  watch: PageWatch
  initiallyOpen: boolean
  onDelete: () => void
}> = ({ watch, initiallyOpen, onDelete }) => {
  const [open, setOpen] = useState(initiallyOpen)
  const { update, checkNow } = usePageWatchMutations()
  const checking = checkNow.isPending && checkNow.variables === watch.id

  const handleCheckNow = async () => {
    try {
      const result = await checkNow.mutateAsync(watch.id)
      if (result.error) toast.error(`Check failed: ${result.error}`)
      else if (result.changed) toast.success('The page changed')
      else toast('No change')
      setOpen(true)
    } catch (error) {
      logError(error, { message: 'Failed to check a page watch' })
      toast.error('Could not reach Roo to check the page')
    }
  }

  const handleToggle = (enabled: boolean) => {
    update.mutate(
      { id: watch.id, patch: { enabled } },
      {
        onError: (error) => {
          toast.error('Couldn’t update the watch. Please try again.')
          logError(error, { message: 'Failed to toggle a page watch' })
        },
      },
    )
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-sm transition-all hover:border-[var(--accent-orange)]/50">
      <div className="flex items-start gap-4">
        <Switch
          checked={watch.enabled}
          onCheckedChange={handleToggle}
          aria-label={`${watch.enabled ? 'Pause' : 'Resume'} ${watch.name}`}
        />
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex items-center gap-2">
            <span className="truncate font-semibold">{watch.name}</span>
            {!watch.enabled && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground text-xs">
                Paused
              </span>
            )}
          </div>
          <a
            href={watch.url}
            target="_blank"
            rel="noopener noreferrer"
            className="mb-2 block truncate text-muted-foreground text-sm hover:underline"
          >
            {watch.url}
            {watch.selector ? ` · ${watch.selector}` : ''}
          </a>
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
            <span>{formatInterval(watch.intervalMinutes)}</span>
            <span>•</span>
            <span>
              {watch.lastCheckedAt
                ? `Checked ${fromNow(watch.lastCheckedAt)}`
                : 'Not checked yet'}
            </span>
            {watch.lastChangedAt && (
              <>
                <span>•</span>
                <span>Changed {fromNow(watch.lastChangedAt)}</span>
              </>
            )}
            {watch.lastError && (
              <>
                <span>•</span>
                <span className="flex items-center gap-1 text-destructive">
                  <AlertTriangle aria-hidden className="size-3" />
                  {watch.lastError}
                </span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleCheckNow}
            disabled={checking}
          >
            {checking ? (
              <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="mr-1.5 h-3 w-3" />
            )}
            Check now
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onDelete}
            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            aria-label={`Delete ${watch.name}`}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>
      <Collapsible open={open} onOpenChange={setOpen} className="mt-4">
        <CollapsibleTrigger className="flex w-full items-center gap-2 text-muted-foreground text-sm hover:text-foreground">
          <ChevronDown
            className={`h-4 w-4 transition-transform duration-200 ${
              open ? 'rotate-180' : ''
            }`}
          />
          <span>Change history</span>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3">
          <WatchHistory watchId={watch.id} open={open} />
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

export interface WatchesPanelProps {
  /** Watch to expand on arrival, e.g. from a change notification. */
  focusWatchId?: string | null
}

/** The "Watches" tab of the Scheduled Tasks page. */
export const WatchesPanel: FC<WatchesPanelProps> = ({ focusWatchId }) => {
  const { data: watches = [], isError, isLoading } = usePageWatches()
  const { create, remove } = usePageWatchMutations()
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const watchToDelete = watches.find((watch) => watch.id === deleteId)

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-4">
        <p className="text-muted-foreground text-sm">
          Get notified when a page's text changes.
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setIsDialogOpen(true)}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          Watch a page
        </Button>
      </div>

      {isError && (
        <p className="text-destructive text-sm">
          Could not reach Roo to load your watches.
        </p>
      )}

      {!isLoading && !isError && watches.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border border-dashed py-12 text-muted-foreground">
          <Eye className="h-10 w-10 opacity-50" />
          <p className="text-sm">
            No watches yet. Watch a page, or ask Roo to "watch this page".
          </p>
        </div>
      )}

      {watches.map((watch) => (
        <WatchCard
          key={watch.id}
          watch={watch}
          initiallyOpen={watch.id === focusWatchId}
          onDelete={() => setDeleteId(watch.id)}
        />
      ))}

      <NewWatchDialog
        open={isDialogOpen}
        onOpenChange={setIsDialogOpen}
        onSave={async (input) => {
          await create.mutateAsync(input)
        }}
      />

      <AlertDialog
        open={deleteId !== null}
        onOpenChange={(open) => !open && setDeleteId(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop watching</AlertDialogTitle>
            <AlertDialogDescription>
              Delete "{watchToDelete?.name}" and its change history?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteId) {
                  remove.mutate(deleteId, {
                    onError: (error) => {
                      toast.error(
                        'Couldn’t delete the watch. Please try again.',
                      )
                      logError(error, {
                        message: 'Failed to delete a page watch',
                      })
                    },
                  })
                }
                setDeleteId(null)
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
