import { storage } from '@wxt-dev/storage'

export interface DeletedConversationEvent {
  conversationId: string
  eventId: string
}

interface DeletedConversationStore {
  getValue: () => Promise<DeletedConversationEvent | null>
  setValue: (value: DeletedConversationEvent) => Promise<void>
  watch: (
    listener: (value: DeletedConversationEvent | null) => void,
  ) => () => void
}

/**
 * Tells every open view that a conversation was deleted, so a panel that still
 * shows it can start a new chat instead of writing to the deleted id.
 */
export const deletedConversationStorage: DeletedConversationStore =
  typeof globalThis.chrome?.storage?.session?.onChanged !== 'undefined'
    ? storage.defineItem<DeletedConversationEvent | null>(
        'session:roo.deleted_conversation',
        { fallback: null },
      )
    : {
        getValue: async () => null,
        setValue: async () => {},
        watch: () => () => {},
      }

export async function announceDeletedConversation(
  conversationId: string,
): Promise<void> {
  await deletedConversationStorage.setValue({
    conversationId,
    eventId: crypto.randomUUID(),
  })
}
