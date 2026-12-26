import { useEffect, useRef } from 'react'

/**
 * Calls back when the user returns to this page: another tab or window may have
 * changed what it shows. For state that lives outside the query cache, which
 * does the same on its own.
 */
export function usePageShown(onShown: () => void): void {
  const latest = useRef(onShown)
  latest.current = onShown

  useEffect(() => {
    const handle = () => {
      if (document.visibilityState === 'visible') latest.current()
    }
    document.addEventListener('visibilitychange', handle)
    window.addEventListener('focus', handle)
    return () => {
      document.removeEventListener('visibilitychange', handle)
      window.removeEventListener('focus', handle)
    }
  }, [])
}
