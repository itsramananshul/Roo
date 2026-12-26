import {
  closeSidePanel,
  isSidePanelOpen,
  openSidePanel,
} from '@/lib/browser/toggleSidePanel'
import {
  onVoiceMessage,
  type PushToTalkPanelState,
  type PushToTalkPhase,
} from '@/lib/voice/hotkeyMessages'
import { HOTKEY_MIN_HOLD_MS } from '@/lib/voice/pushToTalk'
import { pushToTalkSignalStorage } from '@/lib/voice/pushToTalkSignal'

/**
 * Relays push-to-talk key presses from web pages to the side panel of the tab
 * they happened in (see lib/voice/hotkeyMessages.ts for the whole path).
 *
 * A press on a tab whose panel is closed opens it, so holding the key works
 * from anywhere; the freshly mounted panel picks the press up from storage.
 */
export function voicePushToTalk(): void {
  // The worker restarts whenever it idles out (e.g. during a long hold), and
  // the panel skips a signal whose seq equals the last one it saw. Starting
  // from the clock keeps seq increasing across restarts, so a restart cannot
  // make the release repeat the press's seq and get dropped.
  let seq = Date.now()
  const relay = (
    tabId: number,
    phase: PushToTalkPhase,
    opensPanel: boolean,
  ) => {
    seq += 1
    return pushToTalkSignalStorage.setValue({
      tabId,
      phase,
      seq,
      at: Date.now(),
      opensPanel,
    })
  }
  /** A press that may still turn out to be typing instead of a hold. */
  let undecided: { tabId: number } | undefined
  /** The tab whose panel the press opened, while the page has the focus. */
  let openedFor: number | undefined

  onVoiceMessage('voice.pushToTalk', async ({ data, sender }) => {
    const tabId = sender.tab?.id
    const windowId = sender.tab?.windowId
    if (typeof tabId !== 'number' || typeof windowId !== 'number') {
      return { panel: 'unavailable' }
    }

    if (data.phase !== 'down') {
      if (undecided?.tabId === tabId) {
        undecided = undefined
        return { panel: 'closed' }
      }
      const opened = openedFor === tabId
      const typing = data.phase === 'cancel' && opened
      openedFor = undefined
      await relay(tabId, data.phase, opened)
      // A character typed while the panel was opening: the user is writing on
      // the page, so the focus must not go to the panel.
      if (typing) await closeSidePanel({ tabId, windowId })
      return { panel: typing ? 'closed' : 'open' }
    }

    // Opening the panel takes the keyboard away from the page. A character
    // typed with the key must not do that, so a closed panel waits until the
    // key has been held alone for a moment. An open one starts right away.
    const press = { tabId }
    undecided = press
    const readIsOpen = () => isSidePanelOpen(tabId).catch(() => undefined)
    let isOpen = await readIsOpen()
    if (!isOpen) {
      await new Promise((resolve) => setTimeout(resolve, HOTKEY_MIN_HOLD_MS))
      // The user may have opened it meanwhile.
      isOpen = await readIsOpen()
    }
    if (undecided !== press) return { panel: 'closed' }
    undecided = undefined
    // Only a panel known to have been closed may be closed again.
    const opensPanel = isOpen === false
    openedFor = opensPanel ? tabId : undefined

    await relay(tabId, 'down', opensPanel)
    return { panel: await ensurePanelOpen({ tabId, windowId }) }
  })
}

async function ensurePanelOpen(target: {
  tabId: number
  windowId: number
}): Promise<PushToTalkPanelState> {
  try {
    if (await isSidePanelOpen(target.tabId)) {
      return 'open'
    }
    const { opened } = await openSidePanel(target)
    return opened ? 'opened' : 'unavailable'
  } catch {
    return 'unavailable'
  }
}
