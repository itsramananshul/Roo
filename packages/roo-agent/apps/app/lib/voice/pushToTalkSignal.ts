import { storage } from '@wxt-dev/storage'
import type { PushToTalkPhase } from './hotkeyMessages'

export interface PushToTalkSignal {
  tabId: number
  phase: PushToTalkPhase
  /** Increments per signal so two identical phases in a row still notify. */
  seq: number
  at: number
  /** The panel was closed before this hold, which opens it. */
  opensPanel?: boolean
}

/** Older than this, a pending `down` is stale and a fresh panel ignores it. */
export const PENDING_PRESS_MAX_AGE_MS = 10_000

/**
 * The last hop of a key press (see hotkeyMessages.ts). In its own file because
 * defining it already reads session storage, which web pages may not do: the
 * content script must never import this.
 */
export const pushToTalkSignalStorage =
  storage.defineItem<PushToTalkSignal | null>('session:voice.pushToTalk', {
    fallback: null,
  })
