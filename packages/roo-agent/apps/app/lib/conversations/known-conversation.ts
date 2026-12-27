/**
 * Conversations known to have existed on the server in this app session, so a
 * later missing row can be told from an id that was never saved (incognito,
 * or a chat not written yet).
 */
const known = new Set<string>()

export function rememberKnownConversation(conversationId: string): void {
  if (conversationId) known.add(conversationId)
}

export function isKnownConversation(conversationId: string): boolean {
  return known.has(conversationId)
}
