import type { LoggerInterface } from '@roo/shared/types/logger'

// Taken before the server replaces `console` to keep library output out of its
// log. What this logger prints is Roo's own.
const { debug, info, warn, error } = console

export const logger: LoggerInterface = {
  debug(message, meta) {
    debug(message, meta ?? '')
  },
  info(message, meta) {
    info(message, meta ?? '')
  },
  warn(message, meta) {
    warn(message, meta ?? '')
  },
  error(message, meta) {
    error(message, meta ?? '')
  },
}
