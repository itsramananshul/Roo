import { storage } from '@wxt-dev/storage'

/** The unsent message in the side panel of one tab. */
export interface SavedPanelDraft {
  conversationId: string
  /** Nothing was sent in that chat yet; its id does not outlive the page. */
  isNew: boolean
  text: string
  attachedTabIds: number[]
}

/**
 * One entry per tab, so a panel never waits for another one to write. Session
 * storage is the browser's memory: a draft is never on disk, and it ends with
 * the browser like the tab ids do.
 */
const draftKey = (tabId: number) =>
  `session:roo.side_panel.draft.${tabId}` as const

export function readPanelDraft(tabId: number): Promise<SavedPanelDraft | null> {
  return storage.getItem<SavedPanelDraft>(draftKey(tabId))
}

/** The write leaves at once: the page may be gone the next moment. */
export function writePanelDraft(
  tabId: number,
  draft: SavedPanelDraft,
): Promise<void> {
  return storage.setItem(draftKey(tabId), draft)
}

export function removePanelDraft(tabId: number): Promise<void> {
  return storage.removeItem(draftKey(tabId))
}

export async function movePanelDraft(
  fromTabId: number,
  toTabId: number,
): Promise<void> {
  if (fromTabId === toTabId) return
  const draft = await readPanelDraft(fromTabId)
  if (!draft) return
  await writePanelDraft(toTabId, draft)
  await removePanelDraft(fromTabId)
}
