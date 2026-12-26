import { useEffect, useRef, useState } from 'react'
import { getAgentServerUrl } from '@/lib/browser/helpers'

export interface OAuthStatus {
  authenticated: boolean
  email?: string
  provider: string
  /** When the saved sign-in last changed. Older servers don't send it. */
  updatedAt?: number
}

/** Whether `status` is a sign-in made after `before` was read. */
export function isNewSignIn(
  status: OAuthStatus | null,
  before: OAuthStatus | null,
): boolean {
  if (!status?.authenticated) return false
  if (!before?.authenticated || status.updatedAt === undefined) return true
  return status.updatedAt !== before.updatedAt
}

export interface UseOAuthStatusReturn {
  status: OAuthStatus | null
  isPolling: boolean
  /** Polls until a sign-in other than the one in `before` is saved. */
  startPolling: (before: OAuthStatus | null) => void
  stopPolling: () => void
  refresh: () => Promise<OAuthStatus | null>
  disconnect: () => Promise<void>
}

export function useOAuthStatus(provider: string): UseOAuthStatusReturn {
  const [status, setStatus] = useState<OAuthStatus | null>(null)
  const [isPolling, setIsPolling] = useState(false)
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  async function fetchStatus(): Promise<OAuthStatus | null> {
    try {
      const serverUrl = await getAgentServerUrl()
      const res = await fetch(`${serverUrl}/oauth/${provider}/status`)
      if (!res.ok) return null
      const data = (await res.json()) as OAuthStatus
      setStatus(data)
      return data
    } catch {
      return null
    }
  }

  function stopPolling() {
    if (pollIntervalRef.current) clearInterval(pollIntervalRef.current)
    if (pollTimeoutRef.current) clearTimeout(pollTimeoutRef.current)
    pollIntervalRef.current = null
    pollTimeoutRef.current = null
    setIsPolling(false)
  }

  function startPolling(before: OAuthStatus | null) {
    stopPolling()
    setIsPolling(true)

    pollIntervalRef.current = setInterval(async () => {
      const result = await fetchStatus()
      if (isNewSignIn(result, before)) {
        stopPolling()
      }
    }, 2_000)

    pollTimeoutRef.current = setTimeout(stopPolling, 300_000)
  }

  async function disconnect() {
    try {
      const serverUrl = await getAgentServerUrl()
      await fetch(`${serverUrl}/oauth/${provider}`, { method: 'DELETE' })
      setStatus({ authenticated: false, provider })
    } catch {
      // Best-effort disconnect
    }
  }

  // Initial status check on mount
  // biome-ignore lint/correctness/useExhaustiveDependencies: only run on mount
  useEffect(() => {
    fetchStatus()
  }, [])

  // Cleanup on unmount
  // biome-ignore lint/correctness/useExhaustiveDependencies: cleanup only needs to run on unmount
  useEffect(() => {
    return () => stopPolling()
  }, [])

  return {
    status,
    isPolling,
    startPolling,
    stopPolling,
    refresh: fetchStatus,
    disconnect,
  }
}
