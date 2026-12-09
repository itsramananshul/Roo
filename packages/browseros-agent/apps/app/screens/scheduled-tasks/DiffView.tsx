import type { FC } from 'react'
import { cn } from '@/lib/utils'
import { diffBody } from '@/modules/schedules/watches.helpers'

export interface DiffViewProps {
  /** A unified line diff as the server stores it ('' means unchanged). */
  diff: string
  /** Shown instead of an empty diff. */
  emptyLabel?: string
  className?: string
}

/**
 * Renders a server-computed unified diff (scheduled-run "what changed" and
 * page-watch history) with added and removed lines tinted. File headers are
 * dropped; hunk headers become quiet separators.
 */
export const DiffView: FC<DiffViewProps> = ({
  diff,
  emptyLabel = 'No changes since the last run.',
  className,
}) => {
  if (diff === '') {
    return (
      <p className={cn('text-muted-foreground text-xs', className)}>
        {emptyLabel}
      </p>
    )
  }
  const lines = diffBody(diff)

  return (
    <pre
      className={cn(
        'max-h-80 overflow-auto rounded-lg border border-border bg-background p-2 font-mono text-xs leading-relaxed',
        className,
      )}
    >
      {lines.map((line, index) => {
        const kind = line.startsWith('@@')
          ? 'hunk'
          : line.startsWith('+')
            ? 'added'
            : line.startsWith('-')
              ? 'removed'
              : 'context'
        return (
          <div
            // Lines repeat, and the diff is immutable once rendered.
            // biome-ignore lint/suspicious/noArrayIndexKey: static list
            key={index}
            className={cn(
              'whitespace-pre-wrap break-words px-1',
              kind === 'added' &&
                'bg-green-500/10 text-green-700 dark:text-green-400',
              kind === 'removed' &&
                'bg-destructive/10 text-destructive line-through decoration-destructive/40',
              kind === 'hunk' && 'mt-1 text-muted-foreground/70',
              kind === 'context' && 'text-muted-foreground',
            )}
          >
            {kind === 'hunk' ? '⋯' : line}
          </div>
        )
      })}
    </pre>
  )
}
