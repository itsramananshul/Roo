import { toast } from 'sonner'
import { logError } from '@/lib/log-error'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import {
  type SteerChipView,
  steerChipViews,
} from '@/modules/chat/steer-display'
import {
  SteerConflictError,
  useSteerQueue,
  useSteerQueueMutations,
} from '@/modules/chat/steer-queue.hooks'

export interface SteerQueueView {
  steers: SteerChipView[]
  save: (steer: SteerChipView, text: string) => void
  remove: (steer: SteerChipView) => void
  sendNow: (steer: SteerChipView) => void
}

/**
 * Messages typed while the agent works. One can be edited, withdrawn, or
 * sent right away ("send now", which interrupts the current turn) while it
 * waits in the server queue; once the agent has it, the server refuses (409)
 * and it shows as delivered. When the run ends, the server's transcript shows
 * each message where the agent received it, so this view returns nothing.
 */
export function useSteerQueueView(): SteerQueueView {
  const {
    conversationId,
    status,
    reviseSteerMessage,
    pendingSteers,
    countOwnSend,
  } = useChatSessionContext()
  const isRunning = status === 'streaming' || status === 'submitted'
  const { data: queued = [] } = useSteerQueue(conversationId, isRunning)
  const { edit, cancel, steerNow } = useSteerQueueMutations(conversationId)
  const steers = isRunning ? steerChipViews(pendingSteers, queued) : []

  const reportFailure = (error: unknown) => {
    if (error instanceof SteerConflictError) {
      toast.info(error.message)
      return
    }
    toast.error('Couldn’t update the queued message.')
    logError(error, { operation: 'steer-queue' })
  }

  return {
    steers,
    save: (steer, text) =>
      edit.mutate(
        { steerId: steer.id, text },
        {
          onSuccess: (saved) => reviseSteerMessage(saved.id, saved.text),
          onError: reportFailure,
        },
      ),
    remove: (steer) =>
      cancel.mutate(
        { steerId: steer.id },
        {
          onSuccess: () => reviseSteerMessage(steer.id, null),
          onError: reportFailure,
        },
      ),
    sendNow: (steer) => {
      countOwnSend()
      steerNow.mutate({ steerId: steer.id }, { onError: reportFailure })
    },
  }
}

export const STEER_STATE_TEXT: Record<SteerChipView['state'], string> = {
  sending: 'Sending to Roo',
  queued: 'Waiting for the next step',
  delivering: 'Giving it to Roo',
  sent: 'Roo has it',
}
