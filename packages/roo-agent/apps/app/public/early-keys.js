/**
 * Notes the keys that arrive while the side panel is still loading, for
 * lib/voice/earlyKeys.ts. A hold-to-talk press that opens the panel may be let
 * go before the app listens. A plain script, so that it runs before the app.
 */
{
  const events = []
  const note = (event) => events.push(event)
  const stop = () => {
    window.removeEventListener('keydown', note, true)
    window.removeEventListener('keyup', note, true)
  }
  window.addEventListener('keydown', note, true)
  window.addEventListener('keyup', note, true)
  window.rooTakeEarlyKeys = () => {
    stop()
    return events.splice(0)
  }
  // Older presses no longer count (PENDING_PRESS_MAX_AGE_MS).
  setTimeout(window.rooTakeEarlyKeys, 10_000)
}
