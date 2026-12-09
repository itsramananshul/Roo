import type { Playbook, PlaybookKind, PlaybookRoutes } from '@browseros/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { useAgentServerUrl } from '@/modules/browseros/agent-server-url.hooks'
import type { ForkAnchorHint } from '@/modules/chat/conversation-branch'

/**
 * Server state for playbooks: the settings page lists and edits them, and the
 * chat's "Save as playbook" action records one from a conversation. Both go
 * through the local agent server's /playbooks routes.
 */
const PLAYBOOK_QUERY_KEYS = {
  all: (baseUrl: string) => ['playbooks', baseUrl] as const,
}

function playbookClient(baseUrl: string) {
  return hc<PlaybookRoutes>(`${baseUrl}/playbooks`)
}

async function requestError(response: {
  status: number
  json: () => Promise<unknown>
}): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  return new Error(
    body.error ?? `Request failed with status ${response.status}`,
  )
}

export interface UpdatePlaybookPatch {
  name?: string
  kind?: PlaybookKind
  domain?: string | null
  description?: string
  steps?: string
}

/** Lists every playbook and exposes edit and delete. */
export function usePlaybooks() {
  const {
    baseUrl,
    isLoading: urlLoading,
    error: urlError,
  } = useAgentServerUrl()
  const queryClient = useQueryClient()

  const listQuery = useQuery({
    queryKey: PLAYBOOK_QUERY_KEYS.all(baseUrl as string),
    queryFn: async () => {
      const response = await playbookClient(baseUrl as string).index.$get({
        query: {},
      })
      if (!response.ok) throw await requestError(response)
      const body = (await response.json()) as { playbooks: Playbook[] }
      return body.playbooks
    },
    enabled: Boolean(baseUrl),
  })

  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: PLAYBOOK_QUERY_KEYS.all(baseUrl as string),
    })

  const updatePlaybook = useMutation({
    mutationFn: async ({
      id,
      patch,
    }: {
      id: string
      patch: UpdatePlaybookPatch
    }) => {
      const response = await playbookClient(baseUrl as string)[
        ':playbookId'
      ].$patch({ param: { playbookId: id }, json: patch })
      if (!response.ok) throw await requestError(response)
      return (await response.json()) as Playbook
    },
    onSuccess: () => invalidate(),
  })

  const deletePlaybook = useMutation({
    mutationFn: async (id: string) => {
      const response = await playbookClient(baseUrl as string)[
        ':playbookId'
      ].$delete({ param: { playbookId: id } })
      if (!response.ok) throw await requestError(response)
      return id
    },
    onSuccess: () => invalidate(),
  })

  return {
    playbooks: listQuery.data ?? [],
    isLoading: urlLoading || listQuery.isLoading,
    error: urlError ?? listQuery.error,
    updatePlaybook,
    deletePlaybook,
  }
}

/** Records the conversation (up to a message) as a new skill playbook. */
export function useSavePlaybookFromConversation() {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (input: {
      conversationId: string
      messageId?: string
      /** Locates a message the server stored under its own id (live turns). */
      hint?: ForkAnchorHint
      name?: string
    }) => {
      if (!baseUrl) throw new Error('The agent server is not available yet.')
      const response = await playbookClient(baseUrl)['from-conversation'].$post(
        { json: input },
      )
      if (!response.ok) throw await requestError(response)
      return (await response.json()) as Playbook
    },
    onSuccess: () => {
      if (!baseUrl) return
      void queryClient.invalidateQueries({
        queryKey: PLAYBOOK_QUERY_KEYS.all(baseUrl),
      })
    },
  })
}
