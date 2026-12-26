/**
 * Keys pressed while the side panel is still loading.
 *
 * A panel opened by push-to-talk has the focus some time before its code runs.
 * If the key is let go or another one is typed in that time, nobody would see
 * it and the panel would record on and on. So a small script of its own runs
 * this ahead of the app, and the panel asks pushToTalkHold.ts what happened.
 */
export interface EarlyKey {
  type: 'keydown' | 'keyup'
  event: KeyboardEvent
}

const holder = globalThis as { rooTakeEarlyKeys?: () => EarlyKey[] }

export function watchEarlyKeys(target: EventTarget): void {
  const keys: EarlyKey[] = []
  const onKey = (event: Event) => {
    keys.push({
      type: event.type as EarlyKey['type'],
      event: event as KeyboardEvent,
    })
  }
  target.addEventListener('keydown', onKey, true)
  target.addEventListener('keyup', onKey, true)
  holder.rooTakeEarlyKeys = () => {
    target.removeEventListener('keydown', onKey, true)
    target.removeEventListener('keyup', onKey, true)
    holder.rooTakeEarlyKeys = undefined
    return keys
  }
}

/** The keys so far; the panel's own listeners see the later ones. */
export function takeEarlyKeys(): EarlyKey[] {
  return holder.rooTakeEarlyKeys?.() ?? []
}
