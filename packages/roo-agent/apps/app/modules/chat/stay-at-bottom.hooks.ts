/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { type RefObject, useEffect } from 'react'
import type { StickToBottomContext } from 'use-stick-to-bottom'

/**
 * Keeps a transcript that is at the bottom there when the space for it
 * changes: the goal bar, "Up next" or an error note comes or goes, the message
 * box grows with its text and files, the window is resized.
 *
 * The scroll library only watches the height of the text. When the space
 * shrinks, nothing moves and the last lines are hidden; when it grows, the
 * browser moves the transcript to fit, which the library takes for the user
 * scrolling up, and stops following. Someone reading further up is not moved.
 */
export function useStayAtBottom(
  transcript: RefObject<StickToBottomContext | null>,
) {
  useEffect(() => {
    const scroller = transcript.current?.scrollRef.current
    const state = transcript.current?.state
    if (!scroller || !state) return

    let height: number | undefined
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.height
      const gained = height === undefined ? 0 : next - height
      height = next
      if (gained === 0) return

      // While this is set, the library ignores scrolling as not the user's. It
      // does the same when the text changes height, and clears it as late: the
      // browser reports the scroll before or after this runs. It counts for
      // someone further up too, who may just have sent the draft that made the
      // message box tall.
      state.resizeDifference = gained
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (state.resizeDifference === gained) state.resizeDifference = 0
        }, 1)
      })
      if (gained < 0 && state.isAtBottom) {
        state.scrollTop = Math.min(
          state.scrollTop - gained,
          state.calculatedTargetScrollTop,
        )
      }
    })
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [transcript])
}
