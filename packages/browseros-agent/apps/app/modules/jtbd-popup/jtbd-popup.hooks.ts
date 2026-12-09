import { useEffect, useState } from 'react'
import {
  JTBD_POPUP_CLICKED_EVENT,
  JTBD_POPUP_DISMISSED_EVENT,
  JTBD_POPUP_SHOWN_EVENT,
} from '@/lib/constants/analyticsEvents'
import { JTBD_POPUP_CONSTANTS } from '@/lib/jtbd-popup/constants'
import { jtbdPopupStorage } from '@/lib/jtbd-popup/storage'
import { track } from '@/lib/metrics/track'
import {
  isPopupEligible,
  markPopupShown,
  migratePopupState,
} from './jtbd-popup.helpers'

/** The side panel's occasional offer to take the (local) product survey. */
export function useJtbdPopup() {
  const [popupVisible, setPopupVisible] = useState(false)
  const [showDontShowAgain, setShowDontShowAgain] = useState(false)

  useEffect(() => {
    jtbdPopupStorage.getValue().then(async (val) => {
      let next = migratePopupState(val)
      if (next.samplingId === -1) {
        next = { ...next, samplingId: Math.floor(Math.random() * 100) }
      }
      if (next !== val) await jtbdPopupStorage.setValue(next)
    })
  }, [])

  const recordMessageSent = async () => {
    const current = await jtbdPopupStorage.getValue()
    await jtbdPopupStorage.setValue({
      ...current,
      messageCount: current.messageCount + 1,
    })
  }

  const triggerIfEligible = async () => {
    const current = migratePopupState(await jtbdPopupStorage.getValue())
    if (!isPopupEligible(current, JTBD_POPUP_CONSTANTS)) return
    const shown = markPopupShown(current)
    await jtbdPopupStorage.setValue(shown)
    track(JTBD_POPUP_SHOWN_EVENT, {
      messageCount: shown.messageCount,
      shownCount: shown.shownCount,
    })
    setShowDontShowAgain(
      shown.shownCount >= JTBD_POPUP_CONSTANTS.DONT_SHOW_AGAIN_AFTER,
    )
    setPopupVisible(true)
  }

  const onTakeSurvey = async ({
    maxTurns,
    dontShowAgain = false,
  }: {
    maxTurns?: number
    dontShowAgain?: boolean
  } = {}) => {
    const current = await jtbdPopupStorage.getValue()
    // Opening the survey is the answer to the offer; it is not made again.
    await jtbdPopupStorage.setValue({
      ...current,
      surveyTaken: true,
      dontShowAgain: current.dontShowAgain || dontShowAgain,
    })
    track(JTBD_POPUP_CLICKED_EVENT, {
      messageCount: current.messageCount,
      dontShowAgain,
    })
    setPopupVisible(false)
    const query = maxTurns ? `&maxTurns=${maxTurns}` : ''
    window.open(`/app.html?page=survey${query}#/settings/survey`, '_blank')
  }

  const onDismiss = async (dontShowAgain: boolean) => {
    const current = await jtbdPopupStorage.getValue()
    track(JTBD_POPUP_DISMISSED_EVENT, {
      messageCount: current.messageCount,
      dontShowAgain,
    })
    if (dontShowAgain) {
      await jtbdPopupStorage.setValue({ ...current, dontShowAgain: true })
    }
    setPopupVisible(false)
  }

  return {
    popupVisible,
    showDontShowAgain,
    recordMessageSent,
    triggerIfEligible,
    onTakeSurvey,
    onDismiss,
  }
}
