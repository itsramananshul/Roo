import { isSidePanelOpen, openSidePanel } from '@/lib/browser/toggleSidePanel'
import {
  onVoiceMessage,
  type PushToTalkPanelState,
} from '@/lib/voice/hotkeyMessages'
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

  onVoiceMessage('voice.pushToTalk', async ({ data, sender }) => {
    const tabId = sender.tab?.id
    const windowId = sender.tab?.windowId
    if (typeof tabId !== 'number' || typeof windowId !== 'number') {
      return { panel: 'unavailable' }
    }

    seq += 1
    await pushToTalkSignalStorage.setValue({
      tabId,
      phase: data.phase,
      seq,
      at: Date.now(),
    })
    if (data.phase !== 'down') return { panel: 'open' }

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
