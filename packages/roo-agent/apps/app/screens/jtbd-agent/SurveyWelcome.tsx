import { History, Sparkles } from 'lucide-react'
import type { FC } from 'react'
import { Button } from '@/components/ui/button'

export interface Props {
  onStart: () => void
  isLoading?: boolean
  maxQuestions: number
  /** Opens the most recent saved result, when there is one. */
  onViewLast?: () => void
}

export const Welcome: FC<Props> = ({
  onStart,
  isLoading,
  maxQuestions,
  onViewLast,
}) => {
  return (
    <div className="rounded-xl border border-border bg-card p-8 text-center shadow-sm">
      <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-[var(--accent-orange)]/10">
        <Sparkles className="h-8 w-8 text-[var(--accent-orange)]" />
      </div>
      <h3 className="mb-2 font-semibold text-lg">Share your experience</h3>
      <p className="mx-auto mb-2 max-w-md text-muted-foreground text-sm">
        About {maxQuestions} questions, one at a time: what you use Roo for,
        what you used before, what gets in the way and what would make it far
        more useful.
      </p>
      <p className="mx-auto mb-6 max-w-md text-muted-foreground text-xs">
        Uses the model selected in AI settings. At the end you get a summary you
        can save, and you decide whether to send it to the Roo developers.
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button onClick={onStart} disabled={isLoading} size="lg">
          {isLoading ? 'Starting...' : 'Start survey'}
        </Button>
        {onViewLast && (
          <Button onClick={onViewLast} variant="outline" size="lg">
            <History className="mr-2 h-4 w-4" />
            View last result
          </Button>
        )}
      </div>
    </div>
  )
}
