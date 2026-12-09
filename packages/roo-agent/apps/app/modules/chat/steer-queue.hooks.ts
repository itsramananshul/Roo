import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'
import { CHAT_PLATFORM_QUERY_KEYS } from './chat-platform-queries'

/**
 * Client for the live run's steer queue (`/chat/:id/steers`).
 *
 * A steer is an instruction typed while the agent is working. The server holds
 * it until the next model step (or hands it to the CLI); until then the panel
 * can edit or cancel it. Once delivered, the server answers 409 and the chip
 * simply disappears on the next poll.
 */
export interface PendingSteer {
  id: string
  text: string
  createdAt: number
  updatedAt: number
  state: 'queued' | 'delivering'
}

/** Why an edit/cancel did not apply; `delivered` is the expected race loss. */
export class SteerConflictError extends Error {
  constructor(readonly reason: 'delivered' | 'delivering' | 'not_found') {
    super(
      reason === 'not_found'
        ? 'That message is no longer queued'
        : 'The agent already has that message',
    )
    this.name = 'SteerConflictError'
  }
}

/** Polling cadence while a run streams; steers drain at each model step. */
const STEER_POLL_MS = 1_000

async function steersUrl(conversationId: string, steerId?: string) {
  const base = await resolveAgentServerUrl()
  const root = `${base}/chat/${encodeURIComponent(conversationId)}/steers`
  return steerId ? `${root}/${encodeURIComponent(steerId)}` : root
}

async function fetchSteers(conversationId: string): Promise<PendingSteer[]> {
  const response = await fetch(await steersUrl(conversationId), {
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Failed to load queued messages (${response.status})`)
  }
  const data = (await response.json()) as { steers?: PendingSteer[] }
  return data.steers ?? []
}

async function mutateSteer(
  conversationId: string,
  steerId: string,
  init: RequestInit,
  suffix = '',
): Promise<PendingSteer> {
  const response = await fetch(
    `${await steersUrl(conversationId, steerId)}${suffix}`,
    init,
  )
  if (response.status === 404) throw new SteerConflictError('not_found')
  if (response.status === 409) {
    const body = (await response.json().catch(() => ({}))) as {
      reason?: 'delivered' | 'delivering' | 'not_running'
    }
    // "Steer now" after the run ended: the message is no longer queued.
    throw new SteerConflictError(
      body.reason === 'not_running'
        ? 'not_found'
        : (body.reason ?? 'delivered'),
    )
  }
  if (!response.ok) {
    throw new Error(`Failed to update queued message (${response.status})`)
  }
  return ((await response.json()) as { steer: PendingSteer }).steer
}

/** Queued steers for the conversation; polls only while a run is live. */
export function useSteerQueue(conversationId: string, isRunning: boolean) {
  return useQuery({
    queryKey: CHAT_PLATFORM_QUERY_KEYS.steers(conversationId),
    queryFn: () => fetchSteers(conversationId),
    enabled: isRunning,
    refetchInterval: isRunning ? STEER_POLL_MS : false,
    // A finished run has no queue: drop stale chips instead of showing them.
    placeholderData: isRunning ? undefined : [],
  })
}

/**
 * Edit and cancel with optimistic updates, rolled back on a lost race, and
 * "steer now", which asks the server to cut the current turn short so the
 * queued message becomes the next turn right away.
 */
export function useSteerQueueMutations(conversationId: string) {
  const queryClient = useQueryClient()
  const queryKey = CHAT_PLATFORM_QUERY_KEYS.steers(conversationId)

  const optimistic = async (
    apply: (steers: PendingSteer[]) => PendingSteer[],
  ) => {
    await queryClient.cancelQueries({ queryKey })
    const previous = queryClient.getQueryData<PendingSteer[]>(queryKey)
    if (previous) queryClient.setQueryData(queryKey, apply(previous))
    return { previous }
  }

  const rollback = (context: { previous?: PendingSteer[] } | undefined) => {
    if (context?.previous) queryClient.setQueryData(queryKey, context.previous)
  }

  const edit = useMutation({
    mutationFn: ({ steerId, text }: { steerId: string; text: string }) =>
      mutateSteer(conversationId, steerId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      }),
    onMutate: ({ steerId, text }) =>
      optimistic((steers) =>
        steers.map((steer) =>
          steer.id === steerId ? { ...steer, text } : steer,
        ),
      ),
    onError: (_error, _variables, context) => rollback(context),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })

  const cancel = useMutation({
    mutationFn: ({ steerId }: { steerId: string }) =>
      mutateSteer(conversationId, steerId, { method: 'DELETE' }),
    onMutate: ({ steerId }) =>
      optimistic((steers) => steers.filter((steer) => steer.id !== steerId)),
    onError: (_error, _variables, context) => rollback(context),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })

  const steerNow = useMutation({
    mutationFn: ({ steerId }: { steerId: string }) =>
      mutateSteer(conversationId, steerId, { method: 'POST' }, '/now'),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })

  return { edit, cancel, steerNow }
}
