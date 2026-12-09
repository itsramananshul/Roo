export const JTBD_POPUP_CONSTANTS = {
  // First offer the survey once this many messages have been sent
  MESSAGE_THRESHOLD: 10,
  // Messages to wait after an offer before offering again
  REPROMPT_GAP: 40,
  // Never offer more often than this, in total
  MAX_SHOWS: 3,
  // Show to 1 in N users (samplingId % N === 0)
  // Set to 1 to show to everyone
  SAMPLING_DIVISOR: 1,
  // Show "don't show again" checkbox once the popup has been shown this many
  // times (1 = on the first showing)
  DONT_SHOW_AGAIN_AFTER: 1,
} as const
