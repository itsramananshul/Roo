import { afterEach, expect, it } from 'bun:test'
import '@/lib/testing/dialog-dom'
import type { LlmHubProvider } from './models'

const { createElement } = await import('react')
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { HubProvidersList } = await import('./HubProvidersList')

let root: ReturnType<typeof createRoot> | undefined

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount())
    root = undefined
  }
  document.body.replaceChildren()
})

it('shows no ghost row when a provider above two with the same address is removed', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const show = (providers: LlmHubProvider[]) =>
    act(async () => {
      root?.render(
        createElement(HubProvidersList, {
          providers,
          onEditProvider: () => {},
          onDeleteProvider: () => {},
          onAddProvider: () => {},
        }),
      )
    })
  const chat = { name: 'ChatX', url: 'http://x.test' }
  const home = { name: 'Claude home', url: 'http://c.test' }
  const work = { name: 'Claude work', url: 'http://c.test' }
  await show([chat, home, work])
  await show([home, work])
  const names = [...container.querySelectorAll('.font-semibold')].map(
    (node) => node.textContent,
  )
  expect(names).toEqual(['Claude home', 'Claude work'])
})
