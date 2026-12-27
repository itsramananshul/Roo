import { type RefObject, useLayoutEffect } from 'react'

const recent: HTMLElement[] = []

function usable(element: unknown): element is HTMLElement {
  if (!element || typeof element !== 'object') return false
  const candidate = element as HTMLElement
  return (
    typeof candidate.focus === 'function' &&
    candidate.isConnected &&
    candidate !== document.body
  )
}

if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.target
      if (!usable(target)) return
      const index = recent.indexOf(target)
      if (index >= 0) recent.splice(index, 1)
      recent.unshift(target)
      if (recent.length > 8) recent.length = 8
    },
    true,
  )
}

/**
 * Remembers what had focus just before a dialog opens. It mounts inside the
 * Radix content, so it runs while the dialog is open but before focus moves
 * into it. Falls back to the latest still-connected focus target when the
 * opener (such as a menu item) was removed in the same update.
 *
 * @public
 */
export function ReturnFocusTarget({
  targetRef,
}: {
  targetRef: RefObject<HTMLElement | null>
}) {
  useLayoutEffect(() => {
    const active = document.activeElement
    if (usable(active)) {
      targetRef.current = active
      return
    }
    targetRef.current = recent.find((element) => element.isConnected) ?? null
  }, [targetRef])
  return null
}

/**
 * Radix clears focus on close and only restores it to a DialogTrigger, which
 * these dialogs do not have. When nothing else took the focus back, return it
 * to the remembered control instead of the top of the page.
 *
 * @public
 */
export function restoreFocus(
  event: { defaultPrevented: boolean },
  target: HTMLElement | null,
) {
  if (event.defaultPrevented) return
  setTimeout(() => {
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected) return
    const fallback =
      target && usable(target)
        ? target
        : recent.find((element) => usable(element))
    fallback?.focus()
  }, 0)
}
