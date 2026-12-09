/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Chat turns have a single mode. Every turn, whether from the side panel, the
 * new tab, a scheduled job or an API caller, runs the full agent: it answers
 * questions directly and acts in the browser when the request needs it.
 *
 * The request field `mode` stays in the schema so older clients, stored search
 * actions and scheduled jobs that still send `mode: 'chat'` keep working. The
 * value no longer changes the tools or the prompt; it is only logged.
 *
 * How much the agent may do on its own is the separate access mode
 * (`accessMode`: full, auto or manual), which is unchanged.
 *
 * The read-only browser MCP catalogue still exists for external MCP clients
 * that request it explicitly (`/mcp?read_only=1`); chat turns never select it.
 */

import { logger } from '../../lib/logger'

export function noteLegacyChatMode(
  request: { conversationId: string; mode?: 'chat' | 'agent' },
  path: 'browseros' | 'acp' | 'warm',
): void {
  if (request.mode !== 'chat') return
  logger.debug('Request sent legacy mode "chat"; running the unified mode', {
    conversationId: request.conversationId,
    path,
  })
}
