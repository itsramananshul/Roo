import type { PageSnapshot } from '@browseros/shared/schemas/browser-context'
import {
  RuntimeMessageType,
  sendRuntimeMessage,
} from '@/lib/messaging/runtime/runtimeMessages'

/** The minimum a tab needs to be readable: an id and a web URL. */
export interface ReadableTab {
  id?: number
  url?: string
}

/**
 * Reads one tab's page snapshot from the content script running in it.
 * Returns undefined instead of throwing: a tab can be missing the content
 * script (opened before the extension loaded) or restricted to an internal
 * URL, and page awareness must never cost the user their message.
 */
async function readPageContext(
  tabId: number,
): Promise<PageSnapshot | undefined> {
  try {
    return await sendRuntimeMessage(
      RuntimeMessageType.getPageContext,
      undefined,
      tabId,
    )
  } catch {
    return undefined
  }
}

/**
 * Reads every distinct readable tab in parallel, keyed by tab id. The caller
 * passes the active tab and any @-mentioned tabs, so the returned map is what
 * the request browser context attaches to each of those tabs.
 */
export async function readPageContexts(
  tabs: ReadableTab[],
): Promise<Map<number, PageSnapshot>> {
  const tabIds = new Set<number>()
  for (const tab of tabs) {
    if (tab.id !== undefined && tab.url?.startsWith('http')) {
      tabIds.add(tab.id)
    }
  }

  const snapshots = await Promise.all(
    [...tabIds].map(
      async (tabId) => [tabId, await readPageContext(tabId)] as const,
    ),
  )

  return new Map(
    snapshots.filter(
      (entry): entry is readonly [number, PageSnapshot] =>
        entry[1] !== undefined,
    ),
  )
}
