import type {
  MemoryConversationSummary,
  MemoryNote,
  MemoryNoteKind,
  MemoryRoutes,
  MemorySettings,
} from '@browseros/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { useAgentServerUrl } from '@/modules/browseros/agent-server-url.hooks'

const MEMORY_QUERY_KEYS = {
  settings: (baseUrl: string) => ['memory-settings', baseUrl] as const,
  notes: (baseUrl: string, query: string, kind: MemoryNoteKind | 'all') =>
    ['memory-notes', baseUrl, query, kind] as const,
  summaries: (baseUrl: string) => ['memory-summaries', baseUrl] as const,
}

function memoryClient(baseUrl: string) {
  return hc<MemoryRoutes>(`${baseUrl}/memory`)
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

export interface AddMemoryNoteInput {
  text: string
  kind?: MemoryNoteKind
  pinned?: boolean
  /** Host a site rule applies to, e.g. "github.com". */
  scope?: string | null
}

interface UpdateMemoryNotePatch {
  text?: string
  kind?: MemoryNoteKind
  pinned?: boolean
  scope?: string | null
}

/**
 * Reads and edits the local memory the assistant keeps. `kind` narrows the
 * list on the server, so filtering composes with search.
 */
export function useMemory(query = '', kind: MemoryNoteKind | 'all' = 'all') {
  const {
    baseUrl,
    isLoading: urlLoading,
    error: urlError,
  } = useAgentServerUrl()
  const queryClient = useQueryClient()
  const enabled = Boolean(baseUrl)

  const settingsQuery = useQuery({
    queryKey: MEMORY_QUERY_KEYS.settings(baseUrl as string),
    queryFn: async () => {
      const response = await memoryClient(baseUrl as string).settings.$get()
      if (!response.ok) throw await requestError(response)
      return (await response.json()) as MemorySettings
    },
    enabled,
  })

  const notesQuery = useQuery({
    queryKey: MEMORY_QUERY_KEYS.notes(baseUrl as string, query, kind),
    queryFn: async () => {
      const response = await memoryClient(baseUrl as string).notes.$get({
        query: {
          ...(query && { query }),
          ...(kind !== 'all' && { kind }),
        },
      })
      if (!response.ok) throw await requestError(response)
      const body = (await response.json()) as { notes: MemoryNote[] }
      return body.notes
    },
    enabled,
  })

  const summariesQuery = useQuery({
    queryKey: MEMORY_QUERY_KEYS.summaries(baseUrl as string),
    queryFn: async () => {
      const response = await memoryClient(baseUrl as string).summaries.$get()
      if (!response.ok) throw await requestError(response)
      const body = (await response.json()) as {
        summaries: MemoryConversationSummary[]
      }
      return body.summaries
    },
    enabled,
  })

  const invalidateNotes = () =>
    queryClient.invalidateQueries({ queryKey: ['memory-notes', baseUrl] })

  const updateSettings = useMutation({
    mutationFn: async (patch: Partial<MemorySettings>) => {
      const response = await memoryClient(baseUrl as string).settings.$put({
        json: patch,
      })
      if (!response.ok) throw await requestError(response)
      return (await response.json()) as MemorySettings
    },
    onSuccess: (settings) => {
      queryClient.setQueryData(
        MEMORY_QUERY_KEYS.settings(baseUrl as string),
        settings,
      )
    },
  })

  const addNote = useMutation({
    mutationFn: async (input: AddMemoryNoteInput) => {
      const response = await memoryClient(baseUrl as string).notes.$post({
        json: input,
      })
      if (!response.ok) throw await requestError(response)
      return (await response.json()) as MemoryNote
    },
    onSuccess: () => invalidateNotes(),
  })

  const updateNote = useMutation({
    mutationFn: async ({
      id,
      patch,
    }: {
      id: string
      patch: UpdateMemoryNotePatch
    }) => {
      const response = await memoryClient(baseUrl as string).notes[
        ':noteId'
      ].$patch({ param: { noteId: id }, json: patch })
      if (!response.ok) throw await requestError(response)
      return (await response.json()) as MemoryNote
    },
    onSuccess: () => invalidateNotes(),
  })

  const deleteNote = useMutation({
    mutationFn: async (id: string) => {
      const response = await memoryClient(baseUrl as string).notes[
        ':noteId'
      ].$delete({ param: { noteId: id } })
      if (!response.ok) throw await requestError(response)
      return id
    },
    onSuccess: () => invalidateNotes(),
  })

  return {
    settings: settingsQuery.data,
    notes: notesQuery.data ?? [],
    summaries: summariesQuery.data ?? [],
    isLoading: urlLoading || settingsQuery.isLoading || notesQuery.isLoading,
    error: urlError ?? settingsQuery.error ?? notesQuery.error,
    updateSettings,
    addNote,
    updateNote,
    deleteNote,
  }
}
