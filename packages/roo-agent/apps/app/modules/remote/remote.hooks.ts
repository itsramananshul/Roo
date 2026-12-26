import type { RemotePairingCode, RemoteRoutes, RemoteStatus } from '@roo/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { serverError } from '@/lib/server-error'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

const PAIRING_POLL_MS = 2_000

const REMOTE_QUERY_KEYS = {
  status: (baseUrl: string) => ['remote-status', baseUrl] as const,
}

function remoteClient(baseUrl: string) {
  return hc<RemoteRoutes>(`${baseUrl}/remote`)
}

/**
 * Remote access state for the settings page: the enabled switch, the pairing
 * code currently on screen, and the devices that may call the assistant.
 */
export function useRemote() {
  const {
    baseUrl,
    isLoading: urlLoading,
    error: urlError,
  } = useAgentServerUrl()
  const queryClient = useQueryClient()
  const enabled = Boolean(baseUrl)

  const statusQuery = useQuery({
    queryKey: REMOTE_QUERY_KEYS.status(baseUrl as string),
    queryFn: async () => {
      const response = await remoteClient(baseUrl as string).settings.$get()
      if (!response.ok) throw await serverError(response)
      return (await response.json()) as RemoteStatus
    },
    enabled,
    // While a code is on screen: a phone uses it up, or it expires, without
    // anything happening on this page.
    refetchInterval: (query) =>
      query.state.data?.pairing ? PAIRING_POLL_MS : false,
  })

  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: REMOTE_QUERY_KEYS.status(baseUrl as string),
    })

  const setEnabled = useMutation({
    mutationFn: async (nextEnabled: boolean) => {
      const response = await remoteClient(baseUrl as string).settings.$put({
        json: { enabled: nextEnabled },
      })
      if (!response.ok) throw await serverError(response)
      return (await response.json()) as RemoteStatus
    },
    onSuccess: (status) => {
      queryClient.setQueryData(
        REMOTE_QUERY_KEYS.status(baseUrl as string),
        status,
      )
    },
  })

  const createPairing = useMutation({
    mutationFn: async (): Promise<RemotePairingCode> => {
      const response = await remoteClient(baseUrl as string).pairing.$post()
      if (!response.ok) throw await serverError(response)
      return (await response.json()) as RemotePairingCode
    },
    onSuccess: () => invalidate(),
  })

  const revoke = useMutation({
    mutationFn: async (deviceId: string) => {
      const response = await remoteClient(baseUrl as string).devices[
        ':deviceId'
      ].$delete({ param: { deviceId } })
      if (!response.ok) throw await serverError(response)
      return deviceId
    },
    onSuccess: () => invalidate(),
  })

  // The SVG is loaded directly from the local server. The extension's CSP
  // permits loopback images, and the route checks the extension origin.
  const pairing = statusQuery.data?.pairing ?? null
  const qrUrl =
    baseUrl && pairing
      ? `${baseUrl}/remote/pairing/qr.svg?code=${encodeURIComponent(pairing.code)}`
      : null

  return {
    status: statusQuery.data,
    pairing,
    qrUrl,
    isLoading: urlLoading || statusQuery.isLoading,
    error: urlError ?? statusQuery.error,
    setEnabled,
    createPairing,
    revoke,
  }
}
