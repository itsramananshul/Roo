import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import { INTEGRATIONS_QUERY_KEY } from './user-integrations.hooks'

/** What the server says about the user's Klavis key; the key never comes back. */
export interface KlavisApiKeyStatus {
  configured: boolean
  source: 'env' | 'settings' | null
  /** 'own-key' with the user's key, 'built-in' through the relay otherwise. */
  connection?: 'own-key' | 'built-in'
  status: { state: string; message?: string; error?: string }
}

/** Query keys for the Klavis key; invalidate through these, never literals. */
export const KLAVIS_API_KEY_QUERY_KEYS = {
  status: (baseUrl: string | null | undefined) =>
    ['klavis', 'api-key', baseUrl] as const,
}

async function readJson(response: Response): Promise<KlavisApiKeyStatus> {
  const body = (await response.json()) as KlavisApiKeyStatus & {
    error?: string
  }
  if (!response.ok) {
    throw new Error(body.error || `Request failed (${response.status})`)
  }
  return body
}

export function useKlavisApiKey() {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  const queryKey = KLAVIS_API_KEY_QUERY_KEYS.status(baseUrl)

  const status = useQuery({
    queryKey,
    queryFn: async () => readJson(await fetch(`${baseUrl}/klavis/api-key`)),
    enabled: !!baseUrl,
    // While the server is still connecting in the background, keep asking so
    // a refused key shows its error without leaving the page.
    refetchInterval: (query) => {
      const state = query.state.data?.status.state
      return state === 'connecting' || state === 'retrying' ? 300 : false
    },
  })

  const accept = (next: KlavisApiKeyStatus) => {
    queryClient.setQueryData(queryKey, next)
    // The connected apps' sign-ins belong to the key, so a new key or the
    // built-in relay brings another account's list.
    void queryClient.invalidateQueries({
      queryKey: [INTEGRATIONS_QUERY_KEY, baseUrl],
    })
  }

  const save = useMutation({
    mutationFn: async (apiKey: string) =>
      readJson(
        await fetch(`${baseUrl}/klavis/api-key`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey }),
        }),
      ),
    onSuccess: accept,
  })

  const clear = useMutation({
    mutationFn: async () =>
      readJson(await fetch(`${baseUrl}/klavis/api-key`, { method: 'DELETE' })),
    onSuccess: accept,
  })

  return { status, save, clear }
}
