import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const errors: string[] = []
const navigated: Array<{ to: string; options: unknown }> = []
let input:
  | {
      onProviderAdded?: (provider: { id: string }) => void | Promise<void>
      onAgentAdded?: (agentId: string) => void | Promise<void>
    }
  | undefined

mock.module('sonner', () => ({
  toast: {
    error: (message: string) => {
      errors.push(message)
    },
  },
}))
mock.module('react-router', () => ({
  useNavigate: () => (to: string, options: unknown) => {
    navigated.push({ to, options })
  },
}))
mock.module('@/modules/llm-providers/llm-providers.hooks', () => ({
  useLlmProviders: () => ({
    providers: [],
    saveProvider: async (provider: unknown) => provider,
    setDefaultProvider: async () => {
      throw new Error('Failed to set the default provider (500)')
    },
  }),
}))
mock.module('@/screens/ai-settings/AddProviderSection', () => ({
  AddProviderSection: () => null,
}))
mock.module('@/screens/ai-settings/add-provider.hooks', () => ({
  useAddProvider: (options: typeof input) => {
    input = options
    return {}
  },
  AddProviderDialogs: () => null,
}))

const { OnboardingAiPage } = await import('./OnboardingAiPage')

it('still finishes setup and says only the default change failed', async () => {
  renderToStaticMarkup(createElement(OnboardingAiPage))
  await input?.onProviderAdded?.({ id: 'p1' })
  expect(errors).toEqual(['Couldn’t change the default. Please try again.'])
  expect(navigated).toEqual([{ to: '/home', options: { replace: true } }])

  errors.length = 0
  navigated.length = 0
  await input?.onAgentAdded?.('a1')
  expect(errors).toEqual(['Couldn’t change the default. Please try again.'])
  expect(navigated).toEqual([{ to: '/home', options: { replace: true } }])
})
