import { COMPUTER_IS_DARK_KEY, DARK_QUERY } from './appearance'

const CHECK_EVERY_MS = 1000

/**
 * Runs in a hidden page that is open while Roo follows the computer. Tabs and
 * the side panel are told the browser's own Mode (chrome://settings/appearance),
 * which stays Light on a dark computer. A page outside any window is told the
 * computer's. Writing it to localStorage wakes every open Roo page and is
 * there for the next one before it first paints.
 *
 * The query's change event never fires here: the browser holds it back until
 * the page draws a frame, and a hidden page draws none. Its value does stay
 * current, so look every second.
 */
export function reportComputerMode(): void {
  const computer = window.matchMedia(DARK_QUERY)
  const report = () => {
    const isDark = String(computer.matches)
    if (localStorage.getItem(COMPUTER_IS_DARK_KEY) !== isDark) {
      localStorage.setItem(COMPUTER_IS_DARK_KEY, isDark)
    }
  }
  report()
  setInterval(report, CHECK_EVERY_MS)
}
