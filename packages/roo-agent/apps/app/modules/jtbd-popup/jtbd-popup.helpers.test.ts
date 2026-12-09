import { describe, expect, it } from 'bun:test'
import { JTBD_POPUP_CONSTANTS } from '@/lib/jtbd-popup/constants'
import type { JtbdPopupState } from '@/lib/jtbd-popup/storage'
import {
  isPopupEligible,
  markPopupShown,
  migratePopupState,
} from './jtbd-popup.helpers'

const policy = {
  MESSAGE_THRESHOLD: 10,
  REPROMPT_GAP: 40,
  MAX_SHOWS: 3,
  SAMPLING_DIVISOR: 1,
}

function state(overrides: Partial<JtbdPopupState> = {}): JtbdPopupState {
  return {
    messageCount: 10,
    surveyTaken: false,
    samplingId: 7,
    dontShowAgain: false,
    shownCount: 0,
    ...overrides,
  }
}

describe('jtbd popup trigger', () => {
  it('waits for the first threshold, then offers once', () => {
    expect(isPopupEligible(state({ messageCount: 9 }), policy)).toBe(false)
    expect(isPopupEligible(state({ messageCount: 10 }), policy)).toBe(true)
    // Not only on exact multiples: a missed check at 10 still offers at 11.
    expect(isPopupEligible(state({ messageCount: 11 }), policy)).toBe(true)
  })

  it('never offers again once dismissed for good, taken or opened', () => {
    expect(isPopupEligible(state({ dontShowAgain: true }), policy)).toBe(false)
    expect(isPopupEligible(state({ surveyTaken: true }), policy)).toBe(false)
  })

  it('waits the re-prompt gap after a showing', () => {
    const shown = markPopupShown(state({ messageCount: 12 }))
    expect(shown).toMatchObject({ shownCount: 1, lastShownAtCount: 12 })
    expect(isPopupEligible(shown, policy)).toBe(false)
    expect(isPopupEligible({ ...shown, messageCount: 51 }, policy)).toBe(false)
    expect(isPopupEligible({ ...shown, messageCount: 52 }, policy)).toBe(true)
  })

  it('stops after the maximum number of showings', () => {
    let s = state()
    let shows = 0
    for (let count = 10; count <= 1_000; count++) {
      s = { ...s, messageCount: count }
      if (isPopupEligible(s, policy)) {
        s = markPopupShown(s)
        shows++
      }
    }
    expect(shows).toBe(3)
  })

  it('respects sampling and waits for a sampling id', () => {
    const sampled = { ...policy, SAMPLING_DIVISOR: 2 }
    expect(isPopupEligible(state({ samplingId: 3 }), sampled)).toBe(false)
    expect(isPopupEligible(state({ samplingId: 4 }), sampled)).toBe(true)
    expect(isPopupEligible(state({ samplingId: -1 }), policy)).toBe(false)
  })

  it('migrates old state so an upgrade does not re-prompt at once', () => {
    const old = state({ messageCount: 30, shownCount: 2 })
    const migrated = migratePopupState(old)
    expect(migrated.lastShownAtCount).toBe(30)
    expect(isPopupEligible(migrated, policy)).toBe(false)
    expect(isPopupEligible({ ...migrated, messageCount: 70 }, policy)).toBe(
      true,
    )
    // Already current state is returned as is.
    const fresh = state()
    expect(migratePopupState(fresh)).toBe(fresh)
  })

  it('ships a policy that offers the opt-out on the first showing', () => {
    expect(JTBD_POPUP_CONSTANTS.DONT_SHOW_AGAIN_AFTER).toBe(1)
    expect(JTBD_POPUP_CONSTANTS.MAX_SHOWS).toBeGreaterThan(0)
  })
})
