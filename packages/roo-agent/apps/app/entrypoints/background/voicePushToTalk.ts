import { isSidePanelOpen, openSidePanel } from '@/lib/browser/toggleSidePanel'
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
  const relay = (tabId: number, phase: PushToTalkPhase) => {
    seq += 1
    return pushToTalkSignalStorage.setValue({
      tabId,
      phase,
      seq,
      at: Date.now(),
    })
  }
  /** A press that may still turn out to be typing instead of a hold. */
  let undecided: { tabId: number } | undefined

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
      await relay(tabId, data.phase)
      return { panel: 'open' }
    }

    // Opening the panel takes the keyboard away from the page. A character
    // typed with the key must not do that, so a closed panel waits until the
    // key has been held alone for a moment. An open one starts right away.
    const press = { tabId }
    undecided = press
    const isOpen = await isSidePanelOpen(tabId).catch(() => false)
    if (!isOpen) {
      await new Promise((resolve) => setTimeout(resolve, HOTKEY_MIN_HOLD_MS))
    }
    if (undecided !== press) return { panel: 'closed' }
    undecided = undefined

    await relay(tabId, 'down')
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
