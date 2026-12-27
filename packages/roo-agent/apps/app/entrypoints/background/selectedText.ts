import { storage } from '@wxt-dev/storage'
import {
  onRuntimeMessage,
  RuntimeMessageType,
} from '@/lib/messaging/runtime/runtimeMessages'
import {
  type SelectedTextData,
  selectedTextStorage,
} from '@/lib/selected-text/selectedTextStorage'

/** Keeps what is marked on each tab's page while that tab is open. */
export function selectedText(): void {
  // Up to 0.0.200 the marked text was saved to disk, from Incognito pages too,
  // and stayed there after quitting.
  void storage.removeItem('local:selectedTextMap').catch(() => undefined)

  onRuntimeMessage(
    RuntimeMessageType.selectedText,
    async ({ data, sender }) => {
      const tabId = sender.tab?.id
      if (tabId === undefined) return
      await remember(tabId, data && { ...data, tabId, timestamp: Date.now() })
    },
  )

  chrome.tabs.onRemoved.addListener((tabId) => {
    void remember(tabId, null)
  })

  chrome.webNavigation.onHistoryStateUpdated.addListener(({ tabId }) => {
    void remember(tabId, null)
  })
}

let updates: Promise<void> = Promise.resolve()

/** Applies changes one after another: two tabs must not overwrite each other's update. */
function remember(
  tabId: number,
  selection: SelectedTextData | null,
): Promise<void> {
  const update = updates.then(async () => {
    const key = String(tabId)
    const { [key]: previous, ...rest } = await selectedTextStorage.getValue()
    if (selection) {
      await selectedTextStorage.setValue({ ...rest, [key]: selection })
    } else if (previous) {
      await selectedTextStorage.setValue(rest)
    }
  })
  updates = update.catch(() => undefined)
  return update
}
