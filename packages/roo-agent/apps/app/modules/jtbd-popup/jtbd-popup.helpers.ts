import type { JtbdPopupState } from '@/lib/jtbd-popup/storage'

/**
 * When the side panel offers the product survey.
 *
 * It must not nag: once the survey is taken or opened, or "don't show again"
 * is ticked, it never comes back; otherwise it is offered after the first
 * MESSAGE_THRESHOLD messages, then at most every REPROMPT_GAP messages, and
 * never more than MAX_SHOWS times in all.
 */

export interface JtbdPopupPolicy {
  MESSAGE_THRESHOLD: number
  REPROMPT_GAP: number
  MAX_SHOWS: number
  SAMPLING_DIVISOR: number
}

export function isPopupEligible(
  state: JtbdPopupState,
  policy: JtbdPopupPolicy,
): boolean {
  if (state.dontShowAgain || state.surveyTaken) return false
  if (state.messageCount < policy.MESSAGE_THRESHOLD) return false
  if (state.shownCount >= policy.MAX_SHOWS) return false
  // Not yet sampled: decided on the next load, not guessed here.
  if (state.samplingId < 0) return false
  if (state.samplingId % policy.SAMPLING_DIVISOR !== 0) return false
  if (state.shownCount > 0) {
    // State from before the gap existed counts as shown just now, so an
    // upgrade does not immediately re-prompt.
    const lastShownAt = state.lastShownAtCount ?? state.messageCount
    if (state.messageCount - lastShownAt < policy.REPROMPT_GAP) return false
  }
  return true
}

/**
 * Fills in what older saved state lacks, so the gap is measured from the
 * moment of the upgrade.
 */
export function migratePopupState(state: JtbdPopupState): JtbdPopupState {
  if (state.shownCount > 0 && state.lastShownAtCount === undefined) {
    return { ...state, lastShownAtCount: state.messageCount }
  }
  return state
}

export function markPopupShown(state: JtbdPopupState): JtbdPopupState {
  return {
    ...state,
    shownCount: state.shownCount + 1,
    lastShownAtCount: state.messageCount,
  }
}
