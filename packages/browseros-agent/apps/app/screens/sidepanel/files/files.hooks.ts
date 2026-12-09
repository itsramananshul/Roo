import { useMutation, useQuery } from '@tanstack/react-query'
import { useAgentBaseUrl } from '@/modules/chat/chat-platform-queries'

/**
 * Server state for the Files shelf: the agent server's `/files` routes
 * (apps/server/src/api/routes/files.ts). The list is fetched while the shelf
 * is open and refetched on focus, since tools keep writing files mid-run.
 */

/** One entry of `GET /files`; mirrors `ShelfFile` on the server. */
export interface ShelfFile {
  name: string
  path: string
  size: number
  /** ISO 8601. */
  mtime: string
  mediaType: string
  kind: 'download' | 'document' | 'capture'
}

const FILES_QUERY_KEYS = {
  list: (baseUrl: string) => ['files-shelf', baseUrl] as const,
}

async function requestError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  return new Error(
    body.error ?? `Request failed with status ${response.status}`,
  )
}

export function useShelfFiles(enabled: boolean) {
  const baseUrl = useAgentBaseUrl()
  const query = useQuery({
    queryKey: FILES_QUERY_KEYS.list(baseUrl ?? ''),
    queryFn: async () => {
      const response = await fetch(`${baseUrl}/files`)
      if (!response.ok) throw await requestError(response)
      const body = (await response.json()) as { files: ShelfFile[] }
      return body.files
    },
    enabled: enabled && Boolean(baseUrl),
    refetchOnWindowFocus: true,
  })
  return { ...query, baseUrl }
}

export function useRevealFile() {
  const baseUrl = useAgentBaseUrl()
  return useMutation({
    mutationFn: async (path: string) => {
      if (!baseUrl) throw new Error('The local agent server is not reachable.')
      const response = await fetch(`${baseUrl}/files/reveal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      if (!response.ok) throw await requestError(response)
    },
  })
}
