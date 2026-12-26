/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** JSON-RPC's own names for an error. They say nothing about the cause. */
const BARE_MESSAGE = /^(internal error|invalid (request|params))\.?$/i

/** Where agents and model providers put the text of an error. */
const REASON_KEYS = ['details', 'detail', 'message', 'error']

/**
 * What the user reads when a running turn failed: the agent's message, or the
 * reason in the error's data when the message is only "Internal error". A
 * provider's JSON answer is reduced to its text.
 *
 * For the chat only. `error` keeps its own message, which is what the log gets.
 */
export function describeTurnFailure(error: Error): string {
  const message = reasonIn(error.message) ?? error.message
  if (!BARE_MESSAGE.test(message)) return message
  return reasonIn(agentErrorData(error)) ?? message
}

/** The `data` of the agent's JSON-RPC error; see patches/acpx@0.19.3.patch. */
function agentErrorData(error: Error): unknown {
  const cause = error.cause as { acp?: { data?: unknown } } | undefined
  return cause?.acp?.data
}

function reasonIn(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text.startsWith('{')) return text || undefined
    try {
      return reasonIn(JSON.parse(text), depth + 1) ?? text
    } catch {
      return text
    }
  }
  if (!value || typeof value !== 'object') return undefined
  for (const key of REASON_KEYS) {
    const reason = reasonIn((value as Record<string, unknown>)[key], depth + 1)
    if (reason) return reason
  }
  return undefined
}
