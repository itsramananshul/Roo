import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import {
  fetchDefaultBrowserStatus,
  type MakeDefaultResult,
  makeRooDefaultBrowser,
} from '@/lib/default-browser/default-browser'
import { watchWindowFocus } from '@/lib/default-browser/window-focus'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

/**
 * After asking, the answer comes from the system (macOS's confirmation or
 * Windows Settings), so the status is re-read for a while until it changes.
 */
const WATCH_MS = 2_000
const WATCH_FOR_MS = 120_000
/** How often to try again while the server cannot be reached. */
const ERROR_RETRY_MS = 2_000

export function useDefaultBrowser() {
  const { baseUrl, error: urlError } = useAgentServerUrl()
  const [watchingSince, setWatchingSince] = useState<number | null>(null)

  const statusQuery = useQuery({
    queryKey: ['default-browser', baseUrl],
    queryFn: () => fetchDefaultBrowserStatus(baseUrl as string),
    enabled: Boolean(baseUrl),
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      if (query.state.data?.isDefault) return false
      if (query.state.status === 'error') return ERROR_RETRY_MS
      if (watchingSince === null) return false
      return Date.now() - watchingSince < WATCH_FOR_MS ? WATCH_MS : false
    },
  })

  // The choice is made outside Roo, possibly long after WATCH_FOR_MS.
  const { refetch } = statusQuery
  useEffect(() => {
    if (!baseUrl) return
    return watchWindowFocus(window, () => void refetch())
  }, [baseUrl, refetch])

  const makeDefault = useMutation<MakeDefaultResult>({
    mutationFn: () => makeRooDefaultBrowser(baseUrl as string),
    onSuccess: (result) => {
      if (result.outcome !== 'already-default') setWatchingSince(Date.now())
      void refetch()
    },
  })

  const resetMakeDefault = useRef(makeDefault.reset)
  resetMakeDefault.current = makeDefault.reset
  useEffect(() => {
    if (!statusQuery.data?.isDefault) return
    setWatchingSince(null)
    if (makeDefault.data) resetMakeDefault.current()
  }, [statusQuery.data?.isDefault, makeDefault.data])

  useEffect(() => {
    if (watchingSince === null) return
    const timer = setTimeout(() => {
      setWatchingSince(null)
      resetMakeDefault.current()
    }, WATCH_FOR_MS)
    return () => clearTimeout(timer)
  }, [watchingSince])

  return {
    status: statusQuery.data,
    isLoading: statusQuery.isLoading,
    error: urlError ?? statusQuery.error,
    makeDefault,
  }
}
