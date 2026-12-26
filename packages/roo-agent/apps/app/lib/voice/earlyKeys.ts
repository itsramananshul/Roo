declare global {
  interface Window {
    /** Set by public/early-keys.js, the first script of the side panel. */
    rooTakeEarlyKeys?: () => KeyboardEvent[]
  }
}

/** Keys pressed or let go while the panel was loading. Returned only once. */
export function takeEarlyKeys(): KeyboardEvent[] {
  return window.rooTakeEarlyKeys?.() ?? []
}
