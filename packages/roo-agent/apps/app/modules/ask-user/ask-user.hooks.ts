import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import {
  type AskUserAnswerBody,
  type AskUserRequest,
  answerQuestion,
  listPendingQuestions,
} from './ask-user.api'
import { questionsOfScheduledRun } from './ask-user.helpers'
import { pendingQuestionsStorage } from './pending-questions.storage'

/** Query keys for ask_user questions; invalidate through these, never literals. */
export const ASK_USER_QUERY_KEYS = {
  pending: ['ask-user', 'pending'] as const,
}

/** A question can only appear while a run is going, so poll only then. */
const ACTIVE_POLL_MS = 1_500

/**
 * Open questions from agents. Polls while `runActive` (the agent may ask at
 * any step) and once more when the run ends, so a question withdrawn by Stop
 * disappears from the card.
 */
export function usePendingQuestions(runActive: boolean) {
  const queryClient = useQueryClient()
  useEffect(() => {
    let cancelled = false
    const apply = (requests: AskUserRequest[] | null | undefined) => {
      if (!cancelled && Array.isArray(requests)) {
        queryClient.setQueryData(
          [...ASK_USER_QUERY_KEYS.pending, runActive],
          requests,
        )
      }
    }
    const live = pendingQuestionsStorage()
    void live
      .getValue()
      .then(apply)
      .catch(() => undefined)
    const unwatch = live.watch(apply)
    return () => {
      cancelled = true
      unwatch()
    }
  }, [queryClient, runActive])
  return useQuery({
    // runActive in the key makes the run's start and end each fetch once.
    queryKey: [...ASK_USER_QUERY_KEYS.pending, runActive],
    queryFn: () => listPendingQuestions(),
    refetchInterval: runActive ? ACTIVE_POLL_MS : false,
    refetchOnWindowFocus: true,
  })
}

/** The questions a scheduled run waits on, while it is running. */
export function useScheduledRunQuestions(run: {
  id: string
  status: string
}): AskUserRequest[] {
  const { data } = usePendingQuestions(run.status === 'running')
  return questionsOfScheduledRun(data ?? [], run.id)
}

export function useAnswerQuestion() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: AskUserAnswerBody }) =>
      answerQuestion(id, body),
    // Answered here, on the phone, or withdrawn: refetch either way so the
    // card reflects the server.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ASK_USER_QUERY_KEYS.pending }),
  })
}
