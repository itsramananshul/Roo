import type { FC } from 'react'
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
import { useWorkingAgentIds } from '@/modules/agents/agents.hooks'
import type { ChatTargetRef } from '@/modules/chat/sidepanel-chat-targets'
import { useScheduledJobsQuery } from '@/modules/schedules/schedules.hooks'

export interface TargetToDelete extends ChatTargetRef {
  name: string
}

interface DeleteTargetDialogProps {
  /** Stays set while the dialog fades out, so its text does not change. */
  target: TargetToDelete | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  /** Called once the dialog is gone, to put the keyboard focus somewhere. */
  onClosed: () => void
}

function scheduledTasksLine(count: number, kind: ChatTargetRef['kind']) {
  const other = kind === 'acp' ? 'agent' : 'model'
  return count === 1
    ? `1 scheduled task uses it and won’t run until you choose another ${other}.`
    : `${count} scheduled tasks use it and won’t run until you choose another ${other}.`
}

/**
 * Asks before an agent or a provider is deleted, and says what that does. A
 * line about tasks or running work appears only when it is so.
 */
export const DeleteTargetDialog: FC<DeleteTargetDialogProps> = ({
  target,
  open,
  onOpenChange,
  onConfirm,
  onClosed,
}) => {
  const { data: jobs = [] } = useScheduledJobsQuery()
  const workingAgentIds = useWorkingAgentIds(open)

  const isAgent = target?.kind === 'acp'
  const taskCount = jobs.filter((job) => job.providerId === target?.id).length
  const isWorking =
    isAgent && target !== null && workingAgentIds.includes(target.id)

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          // The menu item that opened the dialog is gone by now, so the focus
          // would otherwise be lost.
          event.preventDefault()
          onClosed()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isAgent ? 'Delete Agent' : 'Delete Provider'}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            {/* A name without spaces must break, not widen the box. */}
            <div className="space-y-2 [overflow-wrap:anywhere]">
              <p>
                Are you sure you want to delete "{target?.name}"?
                {isAgent ? ' Its settings will be lost.' : null} This action
                cannot be undone.
              </p>
              {isWorking ? <p>It is working now and will be stopped.</p> : null}
              {taskCount > 0 && target ? (
                <p>{scheduledTasksLine(taskCount, target.kind)}</p>
              ) : null}
              <p>Your chats with it stay.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
