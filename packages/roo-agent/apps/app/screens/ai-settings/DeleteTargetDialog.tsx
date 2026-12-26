import { type FC, memo } from 'react'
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
  /** What is the default after this; see defaultAfterDelete. */
  nextDefault: { name: string } | null | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  /** Called once the dialog is gone, to put the keyboard focus somewhere. */
  onClosed: () => void
}

interface DeleteTargetTextProps {
  open: boolean
  target: TargetToDelete | null
  isWorking: boolean
  /** Tasks that will not run until another agent or model is chosen. */
  heldTasks: number
  /** Tasks that follow the default and go on with the next one. */
  movedTasks: number
  nextDefaultName: string | undefined
}

/** Keeps its text while the dialog fades out, when the delete already shows. */
const DeleteTargetText = memo<DeleteTargetTextProps>(
  ({ target, isWorking, heldTasks, movedTasks, nextDefaultName }) => {
    const isAgent = target?.kind === 'acp'
    const other = isAgent ? 'agent' : 'model'
    return (
      <>
        <p>
          Are you sure you want to delete "{target?.name}"?
          {isAgent ? ' Its settings will be lost.' : null} This action cannot be
          undone.
        </p>
        {isWorking ? <p>It is working now and will be stopped.</p> : null}
        {heldTasks > 0 ? (
          <p>
            {heldTasks === 1
              ? `1 scheduled task uses it and won’t run until you choose another ${other}.`
              : `${heldTasks} scheduled tasks use it and won’t run until you choose another ${other}.`}
          </p>
        ) : null}
        {movedTasks > 0 ? (
          <p>
            {movedTasks === 1
              ? `1 scheduled task uses your default AI. It will use ${nextDefaultName} from now on.`
              : `${movedTasks} scheduled tasks use your default AI. They will use ${nextDefaultName} from now on.`}
          </p>
        ) : null}
        <p>Your chats with it stay.</p>
      </>
    )
  },
  (_, next) => !next.open,
)

/**
 * Asks before an agent or a provider is deleted, and says what that does. A
 * line about tasks or running work appears only when it is so.
 */
export const DeleteTargetDialog: FC<DeleteTargetDialogProps> = ({
  target,
  nextDefault,
  open,
  onOpenChange,
  onConfirm,
  onClosed,
}) => {
  const { data: jobs = [] } = useScheduledJobsQuery()
  const workingAgentIds = useWorkingAgentIds(open)

  const isAgent = target?.kind === 'acp'
  const ownTasks = jobs.filter((job) => job.providerId === target?.id).length
  const followingTasks =
    nextDefault === undefined
      ? 0
      : jobs.filter((job) => !job.providerId && !job.deletedProviderName).length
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
              <DeleteTargetText
                open={open}
                target={target}
                isWorking={isWorking}
                heldTasks={ownTasks + (nextDefault ? 0 : followingTasks)}
                movedTasks={nextDefault ? followingTasks : 0}
                nextDefaultName={nextDefault?.name}
              />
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
