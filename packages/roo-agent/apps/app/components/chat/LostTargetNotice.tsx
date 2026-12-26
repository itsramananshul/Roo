import { Info } from 'lucide-react'
import type { FC } from 'react'
import { cn } from '@/lib/utils'
import type { ChatTargetRef } from '@/modules/chat/sidepanel-chat-targets'

interface LostTargetNoticeProps {
  /** What was deleted: a coding agent or a model provider. */
  kind: ChatTargetRef['kind']
  /** Name of the one the next message goes to. */
  answeredBy: string
  /** `inline` drops the outer margin for surfaces that own their gutter. */
  variant?: 'panel' | 'inline'
}

/**
 * Shown in an old chat whose agent or model was deleted, until the next
 * message. The chat goes on with another one, and that must not be a surprise.
 */
export const LostTargetNotice: FC<LostTargetNoticeProps> = ({
  kind,
  answeredBy,
  variant = 'panel',
}) => (
  <div
    role="status"
    className={cn(
      'flex items-start gap-3 rounded-lg border border-border bg-card p-3',
      variant === 'panel' && 'mx-4',
    )}
  >
    <Info
      aria-hidden
      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
    />
    <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
      <p className="font-medium text-foreground text-sm">
        The {kind === 'acp' ? 'agent' : 'model'} this chat used was deleted
      </p>
      <p className="text-muted-foreground text-xs leading-relaxed">
        {answeredBy} will answer from now on. To use another one, pick it at the
        top.
      </p>
    </div>
  </div>
)
