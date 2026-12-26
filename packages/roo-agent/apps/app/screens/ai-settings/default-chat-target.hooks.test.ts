import { expect, it, mock } from 'bun:test'

const errors: string[] = []
mock.module('sonner', () => ({
  toast: { error: (message: string) => errors.push(message) },
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))

const { useDefaultChatTarget } = await import('./default-chat-target.hooks')

// The row does not change when the save fails, so silence reads as a dead click.
it('says when the default could not be changed', async () => {
  const { selectProvider } = useDefaultChatTarget({
    providers: [],
    agents: [],
    defaultTargetId: null,
    setDefaultProvider: async () => {
      throw new Error('Failed to fetch')
    },
  })
  selectProvider('p1')
  await Bun.sleep(0)
  expect(errors).toEqual(['Couldn’t change the default. Please try again.'])
})
