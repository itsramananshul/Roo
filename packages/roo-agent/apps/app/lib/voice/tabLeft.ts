import { resolvePanelTabId } from '@/lib/browser/panelTab'

/**
 * Calls back when the user leaves the tab this document belongs to: the tab
 * of a side panel, or the tab a full page is open in.
 *
 * A hidden document alone does not say so. It is also hidden while another
 * window covers this one or while the window is minimised, and then the tab is
 * still the open one.
 */
export function watchTabLeft(onLeft: () => void): () => void {
  let disposed = false
  // Looked up once and early: later another tab may be the active one.
  const ownTab = findOwnTab()
  const check = async () => {
    if (document.visibilityState !== 'hidden') return
    const isOpen = await ownTab
      .then(
        async (id) => id !== undefined && (await chrome.tabs.get(id)).active,
      )
      .catch(() => false)
    if (disposed || isOpen || document.visibilityState !== 'hidden') return
    onLeft()
  }
  const onChange = () => void check()
  document.addEventListener('visibilitychange', onChange)
  // A tab can also be changed while the window is covered.
  globalThis.chrome?.tabs?.onActivated?.addListener(onChange)
  return () => {
    disposed = true
    document.removeEventListener('visibilitychange', onChange)
    globalThis.chrome?.tabs?.onActivated?.removeListener(onChange)
  }
}

async function findOwnTab(): Promise<number | undefined> {
  // Undefined in a side panel, which is not in a tab itself.
  const page = await globalThis.chrome?.tabs
    ?.getCurrent?.()
    .catch(() => undefined)
  return page?.id ?? (await resolvePanelTabId().catch(() => undefined))
}
