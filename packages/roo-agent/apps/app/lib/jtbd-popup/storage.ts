import { storage } from '@wxt-dev/storage'

export interface JtbdPopupState {
  messageCount: number
  surveyTaken: boolean
  samplingId: number
  dontShowAgain: boolean
  shownCount: number
  /**
   * messageCount when the popup was last shown. Absent in state saved before
   * the re-prompt gap existed.
   */
  lastShownAtCount?: number
}

export const jtbdPopupStorage = storage.defineItem<JtbdPopupState>(
  'local:jtbdPopupState',
  {
    fallback: {
      messageCount: 0,
      surveyTaken: false,
      samplingId: -1,
      dontShowAgain: false,
      shownCount: 0,
    },
  },
)
