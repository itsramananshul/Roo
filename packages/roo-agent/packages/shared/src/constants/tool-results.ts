/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The `output-error` text the server records for a tool call that a Stop cut
 * short. The server writes it into history so the transcript stays valid for
 * the provider; the panel reads it to show that tool as stopped, not failed.
 */
export const STOPPED_TOOL_ERROR_TEXT =
  'Stopped by the user before this tool finished.'

/**
 * Why the server ended a scheduled run whose question stayed open too long.
 * It becomes the run's saved result, and the app matches on it: asking again
 * at once would not help, so such a run is not retried.
 */
export const NOBODY_ANSWERED_TEXT =
  'Nobody answered the task’s question within 24 hours, so the run was ended.'
