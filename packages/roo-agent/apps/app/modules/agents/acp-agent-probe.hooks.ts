import { useMutation, useQuery } from '@tanstack/react-query'
import { useCallback, useRef } from 'react'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import type { AcpAgentType, AcpProbeResult } from './acp-agent-types'

export interface ProbeCustomAgentInput {
  command: string
  env?: Record<string, string>
  cwd?: string
}

/**
 * Probe a not-yet-saved custom agent by its command. Manual (mutation) rather
 * than a query so the settings "Test connection" button drives it.
 *
 * A probe has no time limit (a first run may download the adapter), so
 * `cancel` aborts the request; the server then stops the adapter process.
 */
export function useProbeCustomAgent() {
  const { baseUrl } = useAgentServerUrl()
  const controller = useRef<AbortController | null>(null)

  const mutation = useMutation<AcpProbeResult, Error, ProbeCustomAgentInput>({
    mutationFn: async ({ command, env, cwd }) => {
      if (!baseUrl) throw new Error('Roo agent server URL is not ready')
      controller.current?.abort()
      const current = new AbortController()
      controller.current = current
      const response = await fetch(`${baseUrl}/acpx/probe`, {
        method: 'POST',
        signal: current.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'custom',
          command,
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
          ...(cwd ? { cwd } : {}),
        }),
      })
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: { message?: string }
        }
        throw new Error(body.error?.message ?? 'Agent probe failed')
      }
      return response.json() as Promise<AcpProbeResult>
    },
  })

  // Stable identity: the dialog lists it in an effect's dependencies.
  const cancel = useCallback(() => {
    controller.current?.abort()
    controller.current = null
  }, [])

  return { ...mutation, cancel }
}

export function useAcpAgentProbe(
  type: AcpAgentType | undefined,
  enabled = true,
) {
  const { baseUrl } = useAgentServerUrl()

  return useQuery<AcpProbeResult>({
    queryKey: ['acp-agent-probe', type, baseUrl],
    enabled: enabled && Boolean(type && baseUrl),
    staleTime: 0,
    // The query's signal aborts when nothing needs the result any more
    // (the picker closed), which stops the probe on the server.
    queryFn: async ({ signal }) => {
      const response = await fetch(`${baseUrl}/acpx/probe`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type }),
      })
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: { message?: string }
        }
        throw new Error(body.error?.message ?? 'Agent probe failed')
      }
      return response.json() as Promise<AcpProbeResult>
    },
  })
}
