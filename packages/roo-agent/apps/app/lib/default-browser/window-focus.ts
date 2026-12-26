/**
 * Calls back each time the user returns to this window; returns the stop.
 *
 * TanStack Query's `refetchOnWindowFocus` only sees the tab being hidden and
 * shown again. A window beside or partly over Roo, such as Windows Settings,
 * never hides the tab, so coming back from it has to be watched here.
 */
export function watchWindowFocus(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  onReturn: () => void,
): () => void {
  target.addEventListener('focus', onReturn)
  return () => target.removeEventListener('focus', onReturn)
}
