/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { anyErrorLog, comesFromAgent } from './agents/acp/start-failure'
import { logger } from './logger'

/**
 * A promise nobody awaited that rejects is a bug, but it must not take the
 * server down: that ends every task running in every tab at once. Log it and
 * keep serving.
 */
export function logUnhandledRejection(reason: unknown): void {
  logger.error('Unhandled promise rejection', {
    ...anyErrorLog(reason),
    // A stack repeats the message.
    stack:
      reason instanceof Error && !comesFromAgent(reason)
        ? reason.stack
        : undefined,
  })
}
