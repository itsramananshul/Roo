import type { PointRoutes } from '@roo/server'
import { hc } from 'hono/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import type { PointedElement } from './point-at'

/** How often the panel asks whether the user has picked yet. */
const POLL_MS = 400

type PickState =
  | { status: 'picked'; element: PointedElement }
  | { status: 'cancelled' }
  | { status: 'error'; error: string }

type CurrentPick = {
  pickId: string | null
  stopped: boolean
  keepalive?: boolean
}

function client(baseUrl: string) {
  return hc<PointRoutes>(`${baseUrl}/point`)
}

async function errorOf(response: {
  status: number
  json: () => Promise<unknown>
}): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  return body.error ?? `Request failed with status ${response.status}`
}

/**
 * Runs one "Point at it" pick in the tab the panel belongs to: starts the
 * picker, polls until the user clicks an element or presses Esc, and can be
 * cancelled from the panel. Unmounting or closing the panel cancels it.
 */
export function usePointAt() {
  const { baseUrl } = useAgentServerUrl()
  const [pointing, setPointing] = useState(false)
  const current = useRef<CurrentPick | null>(null)

  const cancel = useCallback(
    async (keepalive = false) => {
      const pick = current.current
      if (!pick || !baseUrl) return
      pick.stopped = true
      if (keepalive) pick.keepalive = true
      current.current = null
      setPointing(false)
      const pickId = pick.pickId
      if (!pickId) return
      if (pick.keepalive) {
        void fetch(`${baseUrl}/point/${encodeURIComponent(pickId)}/cancel`, {
          method: 'POST',
          keepalive: true,
        }).catch(() => undefined)
        return
      }
      await client(baseUrl)
        [':pickId'].cancel.$post({ param: { pickId } })
        .catch(() => undefined)
    },
    [baseUrl],
  )

  useEffect(() => {
    const onPageHide = () => {
      void cancel(true)
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      void cancel()
    }
  }, [cancel])

  const point = useCallback(
    async (tabId: number, prompt?: string): Promise<PickState> => {
      if (!baseUrl) {
        return {
          status: 'error',
          error: 'The agent server is not available yet.',
        }
      }
      if (current.current) {
        await cancel()
        return { status: 'cancelled' }
      }
      const api = client(baseUrl)
      const pick: CurrentPick = { pickId: null, stopped: false }
      current.current = pick
      setPointing(true)
      try {
        const started = await api.start.$post({ json: { tabId, prompt } })
        if (!started.ok) {
          return { status: 'error', error: await errorOf(started) }
        }
        const { pickId } = (await started.json()) as { pickId: string }
        pick.pickId = pickId
        if (pick.stopped) {
          if (pick.keepalive) {
            void fetch(
              `${baseUrl}/point/${encodeURIComponent(pickId)}/cancel`,
              { method: 'POST', keepalive: true },
            ).catch(() => undefined)
          } else {
            await api[':pickId'].cancel
              .$post({ param: { pickId } })
              .catch(() => undefined)
          }
          return { status: 'cancelled' }
        }
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS))
          if (pick.stopped) return { status: 'cancelled' }
          const polled = await api[':pickId'].$get({ param: { pickId } })
          if (!polled.ok) {
            return { status: 'error', error: await errorOf(polled) }
          }
          const body = (await polled.json()) as
            | { status: 'waiting' }
            | { status: 'cancelled' }
            | { status: 'error'; error: string }
            | PointedElement
          if (body.status === 'waiting') continue
          if (body.status === 'picked') {
            return { status: 'picked', element: body }
          }
          return body
        }
      } finally {
        if (current.current === pick) {
          current.current = null
          setPointing(false)
        }
      }
    },
    [baseUrl, cancel],
  )

  return { point, cancel, pointing }
}
