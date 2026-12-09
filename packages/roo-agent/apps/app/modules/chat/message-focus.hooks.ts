import type { UIMessage } from 'ai'
import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  clearMessageFocus,
  peekMessageFocus,
  subscribeMessageFocus,
} from './conversation-branch'

const HIGHLIGHT_MS = 2_400

/**
 * Scrolls the transcript to a message requested by search or a "Branched
 * from" link, once that message is rendered, and returns its id briefly so it
 * can be highlighted.
 *
 * Search hits carry stored ids. A conversation that is live in this panel may
 * hold client ids for the same messages, so when the id is absent the request
 * stays pending rather than scrolling somewhere wrong.
 */
export function useMessageFocus(
  conversationId: string,
  messages: readonly UIMessage[],
): string | undefined {
  const requested = useSyncExternalStore(
    subscribeMessageFocus,
    () => peekMessageFocus(conversationId),
    () => undefined,
  )
  const [highlighted, setHighlighted] = useState<string | undefined>()
  const present = Boolean(
    requested && messages.some((message) => message.id === requested),
  )

  // Claim the request once its message is on screen. Clearing it re-renders
  // with no request, so the scroll and highlight live in their own effect.
  useEffect(() => {
    if (!requested || !present) return
    clearMessageFocus(conversationId)
    setHighlighted(requested)
  }, [conversationId, requested, present])

  useEffect(() => {
    if (!highlighted) return
    // Wait a frame so the restored transcript has laid out.
    const frame = requestAnimationFrame(() => {
      document
        .querySelector(`[data-message-id="${CSS.escape(highlighted)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
    const timer = setTimeout(() => setHighlighted(undefined), HIGHLIGHT_MS)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [highlighted])

  return highlighted
}
