import { beforeEach, describe, expect, it, mock } from 'bun:test'

const saved = new Map<string, unknown>()
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: <T>(key: string, options?: { fallback?: T }) => ({
      getValue: async () =>
        structuredClone(saved.has(key) ? saved.get(key) : options?.fallback),
      setValue: async (value: T) => {
        saved.set(key, structuredClone(value))
      },
    }),
  },
}))
const { conversationPanelSelectionsStorage, moveConversationForTab } =
  await import('./conversationPanelStorage')

describe('moving a tab panel selection', () => {
  beforeEach(async () => {
    await conversationPanelSelectionsStorage.setValue({})
  })

  it('moves the old tab selection to the replaced tab id', async () => {
    await conversationPanelSelectionsStorage.setValue({
      '10': 'chat',
      '11': 'other',
    })
    await moveConversationForTab(10, 20)
    expect(await conversationPanelSelectionsStorage.getValue()).toEqual({
      '11': 'other',
      '20': 'chat',
    })
  })

  it('leaves the new tab selection alone when the old tab had none', async () => {
    await conversationPanelSelectionsStorage.setValue({ '20': 'kept' })
    await moveConversationForTab(10, 20)
    expect(await conversationPanelSelectionsStorage.getValue()).toEqual({
      '20': 'kept',
    })
  })
})
