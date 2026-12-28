import { storage } from '@wxt-dev/storage'

interface KnownConversationStore {
  getValue: () => Promise<string[]>
  setValue: (ids: string[]) => Promise<void>
}

/**
 * Conversations known to have existed on the server, so a later missing row
 * can be told from an id that was never saved (incognito, or a chat not
 * written yet). Kept in local storage: a home page restored when the browser
 * starts can name a chat that was deleted while it was closed.
 */
const store: KnownConversationStore =
  typeof globalThis.chrome?.storage?.local?.onChanged !== 'undefined'
    ? storage.defineItem<string[]>('local:roo.known_conversations', {
        fallback: [],
      })
    : {
        getValue: async () => [],
        setValue: async () => {},
      }

const known = new Set<string>()
let writtenCount = 0
let writes: Promise<void> = Promise.resolve()

/** Two views write the same store, so read and write under one lock. */
async function withWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks?.request) {
    return locks.request('roo-known-conversations', () => work())
  }
  return work()
}

export function rememberKnownConversation(conversationId: string): void {
  if (!conversationId || known.has(conversationId)) return
  known.add(conversationId)
  writes = writes
    .then(() =>
      withWriteLock(async () => {
        if (known.size === writtenCount) return
        const stored = await store.getValue().catch(() => [] as string[])
        const merged = new Set(Array.isArray(stored) ? stored : [])
        for (const id of known) merged.add(id)
        const count = known.size
        await store.setValue([...merged])
        writtenCount = Math.max(writtenCount, count)
      }),
    )
    .catch(() => undefined)
}

export async function isKnownConversation(
  conversationId: string,
): Promise<boolean> {
  if (known.has(conversationId)) return true
  const stored = await store.getValue().catch(() => [] as string[])
  return Array.isArray(stored) && stored.includes(conversationId)
}
