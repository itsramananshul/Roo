import { useEffect, useState } from 'react'
import {
  agentServerUrlRetryDelayMs,
  resolveAgentServerUrl,
} from './agent-server-url.helpers'

export type UseAgentServerUrlResult =
  | { baseUrl: string; isLoading: false; error: null }
  | { baseUrl?: never; isLoading: true; error: null }
  | { baseUrl?: never; isLoading: false; error: Error }

/**
 * Resolves the local Roo server URL used by React surfaces.
 *
 * A failed resolve is reported as an error but not final: the hook keeps
 * asking with backoff, so the surface recovers without a reload once the
 * server's port is published.
 */
export function useAgentServerUrl(): UseAgentServerUrlResult {
  const [state, setState] = useState<UseAgentServerUrlResult>({
    isLoading: true,
    error: null,
  })

  useEffect(() => {
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let failures = 0

    async function loadUrl() {
      try {
        const url = await resolveAgentServerUrl()
        if (!cancelled) {
          setState({ baseUrl: url, isLoading: false, error: null })
        }
      } catch (e) {
        if (cancelled) return
        failures += 1
        setState({
          isLoading: false,
          error: e instanceof Error ? e : new Error(String(e)),
        })
        retryTimer = setTimeout(() => {
          void loadUrl()
        }, agentServerUrlRetryDelayMs(failures))
      }
    }

    void loadUrl()

    return () => {
      cancelled = true
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [])

  return state
}
