/**
 * The user's sticky model choice per coding agent.
 *
 * Two different things decide which model an ACP agent runs:
 * - the agent's configured default, set in agent settings and stored on the
 *   agent row (`modelId`), which every surface (schedules, remote, new chats)
 *   falls back to;
 * - the model the user last picked in a chat, which new conversations with
 *   that agent keep using so a choice survives a new chat, another tab or a
 *   restart.
 *
 * The second used to be written over the first, so picking "Agent default" in
 * a chat erased the configured default. It now lives here, in extension
 * storage keyed by agent id, and picking "Agent default" removes only this
 * entry. No server schema is involved: the preference belongs to this browser
 * profile's UI, not to the agent's launch configuration.
 */

/** Agent id to the model id the user last chose for it in chat. */
export type AcpModelPreferences = Readonly<Record<string, string>>

/**
 * Returns the preferences with this agent's choice set, or removed when the
 * user picked "Agent default" (`undefined`). Other agents are untouched.
 */
export function withAcpModelPreference(
  preferences: AcpModelPreferences,
  agentId: string,
  modelId: string | undefined,
): AcpModelPreferences {
  const trimmed = modelId?.trim()
  const { [agentId]: _previous, ...rest } = preferences
  return trimmed ? { ...rest, [agentId]: trimmed } : rest
}

/** Keeps only string entries, so a malformed stored value cannot leak in. */
export function sanitizeAcpModelPreferences(
  value: unknown,
): AcpModelPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && entry[1].trim().length > 0,
  )
  return Object.fromEntries(entries)
}

/**
 * The model override a conversation sends. A model pinned on this
 * conversation wins; otherwise the user's sticky choice for the agent; with
 * neither, `undefined` lets the server use the agent's configured default.
 */
export function resolveAcpModelOverride(
  conversationModelId: string | undefined,
  preferences: AcpModelPreferences,
  agentId: string | undefined,
): string | undefined {
  if (conversationModelId) return conversationModelId
  return agentId ? preferences[agentId] : undefined
}

export interface AcpModelChoicePersistence {
  /** Pins (or with null, unpins) the model on the conversation row. */
  pinConversation: (pin: { modelId: string } | null) => Promise<unknown>
  /** Stores (or with undefined, clears) the sticky choice for the agent. */
  savePreference: (
    agentId: string,
    modelId: string | undefined,
  ) => Promise<unknown>
}

/**
 * Persists a model picked in chat: on the conversation, and as the agent's
 * sticky choice. It deliberately has no way to touch the agent row, so the
 * default configured in agent settings survives every pick, including
 * "Agent default". Both writes are attempted; failures are returned for the
 * caller to report.
 */
export async function persistAcpModelChoice(
  agentId: string,
  modelId: string | undefined,
  persistence: AcpModelChoicePersistence,
): Promise<unknown[]> {
  const results = await Promise.allSettled([
    persistence.pinConversation(modelId ? { modelId } : null),
    persistence.savePreference(agentId, modelId),
  ])
  return results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  )
}
