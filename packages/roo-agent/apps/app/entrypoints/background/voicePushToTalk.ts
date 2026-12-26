import {
  closeSidePanel,
  isSidePanelOpen,
  openSidePanel,
  type SidePanelTarget,
} from '@/lib/browser/toggleSidePanel'
import {
  onVoiceMessage,
  type PushToTalkPanelState,
  type PushToTalkPhase,
} from '@/lib/voice/hotkeyMessages'
import { pushToTalkSignalStorage } from '@/lib/voice/pushToTalkSignal'

/** What the press going on in a tab has done so far. */
interface Press {
  /** The panel was told about it. */
  signalled: boolean
  /** It opened the panel, which therefore goes away if it is cancelled. */
  openedPanel: boolean
}

/**
 * Relays push-to-talk key presses from web pages to the side panel of the tab
 * they happened in (see lib/voice/hotkeyMessages.ts for the whole path).
 *
 * Holding the key on a tab whose panel is closed opens it, so it works from
 * anywhere; the freshly mounted panel picks the press up from storage.
 */
export function voicePushToTalk(): void {
  // The worker restarts whenever it idles out (e.g. during a long hold), and
  // the panel skips a signal whose seq equals the last one it saw. Starting
  // from the clock keeps seq increasing across restarts, so a restart cannot
  // make the release repeat the press's seq and get dropped.
  let seq = Date.now()
  const presses = new Map<number, Press>()

  const signal = (tabId: number, phase: PushToTalkPhase) => {
    seq += 1
    return pushToTalkSignalStorage.setValue({
      tabId,
      phase,
      seq,
      at: Date.now(),
    })
  }

  // Looking whether the panel is open takes a moment. One message at a time,
  // so that a quick release can't overtake its own press.
  let last: Promise<unknown> = Promise.resolve()
  const inOrder = <T>(action: () => Promise<T>): Promise<T> => {
    const next = last.then(action)
    last = next.catch(() => undefined)
    return next
  }

  const down = async (target: SidePanelTarget): Promise<boolean> => {
    const { tabId } = target
    const open = await isPanelOpen(tabId)
    presses.set(tabId, { signalled: open, openedPanel: false })
    if (open) await signal(tabId, 'down')
    return open
  }

  /** Whether the panel is still to be opened. */
  const held = async (target: SidePanelTarget): Promise<boolean> => {
    const { tabId } = target
    const press = presses.get(tabId)
    if (press?.signalled) return false
    const open = await isPanelOpen(tabId)
    presses.set(tabId, { signalled: true, openedPanel: !open })
    await signal(tabId, 'down')
    return !open
  }

  onVoiceMessage('voice.pushToTalk', async ({ data, sender }) => {
    const tabId = sender.tab?.id
    const windowId = sender.tab?.windowId
    if (typeof tabId !== 'number' || typeof windowId !== 'number') {
      return { panel: 'unavailable' }
    }
    const target = { tabId, windowId }
    const { phase } = data

    if (phase === 'down') {
      const open = await inOrder(() => down(target))
      return { panel: open ? 'open' : 'closed' }
    }
    if (phase === 'held') {
      const mustOpen = await inOrder(() => held(target))
      return { panel: mustOpen ? await openPanel(target) : 'open' }
    }

    const press = await inOrder(async () => {
      await signal(tabId, phase)
      const ended = presses.get(tabId)
      presses.delete(tabId)
      return ended
    })
    // Another key was typed while the panel was opening: the user is writing
    // on the page, so the focus goes back there.
    if (phase === 'cancel' && press?.openedPanel) {
      await closeSidePanel(target)
      return { panel: 'closed' }
    }
    return { panel: 'open' }
  })
}

async function isPanelOpen(tabId: number): Promise<boolean> {
  try {
    return await isSidePanelOpen(tabId)
  } catch {
    return false
  }
}

async function openPanel(
  target: SidePanelTarget,
): Promise<PushToTalkPanelState> {
  try {
    const { opened } = await openSidePanel(target)
    return opened ? 'opened' : 'unavailable'
  } catch {
    return 'unavailable'
  }
}
