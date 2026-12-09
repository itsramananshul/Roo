import { Play, Target, X } from 'lucide-react'
import type { FC } from 'react'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'

const buttonClass =
  'shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground'

/**
 * The conversation's standing goal (`/goal`) above the composer. A goal the
 * user stopped is paused, not silently resumed: it offers Resume (which
 * continues the goal loop) and Clear.
 */
export const GoalBanner: FC = () => {
  const { goal, status, setConversationGoal, resumeGoal } =
    useChatSessionContext()
  if (!goal) return null
  const running = status === 'streaming' || status === 'submitted'
  const paused = goal.status === 'paused'
  const label =
    goal.status === 'active' ? (running ? 'working' : 'active') : goal.status

  return (
    <div className="mx-3 mb-1 flex items-center gap-2 rounded-lg border border-[var(--accent-orange)]/30 bg-[var(--accent-orange)]/5 px-2.5 py-1.5 text-xs">
      <Target className="h-3.5 w-3.5 shrink-0 text-[var(--accent-orange)]" />
      <span
        className="min-w-0 flex-1 truncate"
        title={goal.message ? `${goal.text}\n${goal.message}` : goal.text}
      >
        <span className="font-medium">{paused ? 'Goal paused:' : 'Goal:'}</span>{' '}
        {goal.text}
      </span>
      {paused ? (
        <button
          type="button"
          title="Resume goal"
          onClick={() => void resumeGoal()}
          className={`${buttonClass} flex items-center gap-0.5`}
        >
          <Play className="h-3.5 w-3.5" />
          <span>Resume</span>
        </button>
      ) : (
        <span className="shrink-0 text-muted-foreground">{label}</span>
      )}
      <button
        type="button"
        title="Clear goal"
        onClick={() => void setConversationGoal(null)}
        className={buttonClass}
      >
        <X className="h-3.5 w-3.5" />
        <span className="sr-only">Clear goal</span>
      </button>
    </div>
  )
}
