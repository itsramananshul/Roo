import { storage } from '@wxt-dev/storage'

interface KnownConversationStore {
  getValue: () => Promise<string[]>
  setValue: (ids: string[]) => Promise<void>
}

/**
 * Conversations known to have existed on the server in this browser session,
 * so a later missing row can be told from an id that was never saved
 * (incognito, or a chat not written yet). Kept in session storage so a fresh
 * page or another view still knows a chat from history was deleted.
 */
const store: KnownConversationStore =
  typeof globalThis.chrome?.storage?.session?.onChanged !== 'undefined'
    ? storage.defineItem<string[]>('session:roo.known_conversations', {
        fallback: [],
      })
    : {
        getValue: async () => [],
        setValue: async () => {},
      }

const known = new Set<string>()
const pending = new Set<string>()
let writes: Promise<void> = Promise.resolve()

export function rememberKnownConversation(conversationId: string): void {
  if (!conversationId) return
  known.add(conversationId)
  pending.add(conversationId)
  writes = writes
    .then(async () => {
      if (pending.size === 0) return
      const stored = await store.getValue().catch(() => [] as string[])
      const merged = new Set(Array.isArray(stored) ? stored : [])
      for (const id of known) merged.add(id)
      for (const id of pending) merged.add(id)
      pending.clear()
      await store.setValue([...merged])
    })
    .catch(() => undefined)
}

export async function isKnownConversation(
  conversationId: string,
): Promise<boolean> {
  if (known.has(conversationId)) return true
  const stored = await store.getValue().catch(() => [] as string[])
  return Array.isArray(stored) && stored.includes(conversationId)
}
