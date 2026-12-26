/**
 * Which open views (side panels, new-tab chats) show a conversation. Every
 * view holds a browser lock named after the conversation it shows. The browser
 * drops the lock with the page, so a closed panel never counts as open.
 */
const lockPrefix = (conversationId: string) =>
  `roo-shown-conversation:${conversationId}:`

/** Marks the conversation as shown in this view until the result is called. */
export function markConversationShown(
  conversationId: string,
  viewId: string,
): () => void {
  const { promise: hidden, resolve: hide } = Promise.withResolvers<void>()
  void navigator.locks
    ?.request(`${lockPrefix(conversationId)}${viewId}`, () => hidden)
    .catch(() => undefined)
  return hide
}

/** Whether another open view shows the conversation too. */
export async function isShownInAnotherView(
  conversationId: string,
  viewId: string,
): Promise<boolean> {
  const prefix = lockPrefix(conversationId)
  try {
    const { held = [] } = await navigator.locks.query()
    return held.some(
      ({ name }) => name?.startsWith(prefix) && name !== `${prefix}${viewId}`,
    )
  } catch {
    return false
  }
}
