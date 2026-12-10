import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/**
 * Chromium hides background tabs and produces no frames for them, and mouse
 * input waits on a frame: in a hidden tab every mouseMoved takes about 5 s
 * to be acknowledged, and mouseWheel and touch events are never acknowledged
 * at all (the call sits until the 60 s CDP request timeout). With focus
 * emulation on, the renderer treats the page as focused and visible and the
 * same events are acknowledged in milliseconds. Measured on Chromium 155
 * headless, tab opened with Browser.createTab background:true.
 *
 * So every mouse or touch dispatch first turns focus emulation on for its
 * debugger session, once per session. It is a per-session override: it ends
 * when the session detaches, and `forgetInputFocus` lets a caller that turns
 * it off (tab-guard releaseTabLive) have it turned on again before the next
 * input.
 */
const focused = new WeakMap<ProtocolApi, Promise<void>>()

/**
 * How long input waits on the override before going ahead without it. The
 * browser answers it in a few milliseconds; this only keeps a page that
 * answers nothing from adding its own wait in front of the input's.
 */
export const INPUT_FOCUS_WAIT_MS = 1_000

/** Turns on focus emulation for `session` before its first input. */
export function ensureInputFocus(session: ProtocolApi): Promise<void> {
  const known = focused.get(session)
  if (known) return known
  const emulation = (session as Partial<ProtocolApi>).Emulation
  if (typeof emulation?.setFocusEmulationEnabled !== 'function') {
    return Promise.resolve()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const applied = emulation.setFocusEmulationEnabled({ enabled: true }).then(
    () => {},
    // A session that cannot take it (some frame targets) still takes input.
    () => {},
  )
  const ready = Promise.race([
    applied,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, INPUT_FOCUS_WAIT_MS)
    }),
  ]).finally(() => clearTimeout(timer))
  focused.set(session, ready)
  return ready
}

/** Marks focus emulation as off for `session`, so the next input turns it on. */
export function forgetInputFocus(session: ProtocolApi): void {
  focused.delete(session)
}
