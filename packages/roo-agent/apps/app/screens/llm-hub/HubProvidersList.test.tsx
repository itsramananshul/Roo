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

it('wraps the row buttons and list header in a very narrow window', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      createElement(HubProvidersList, {
        providers: [{ name: 'Work', url: 'https://work.example' }],
        onEditProvider: () => {},
        onDeleteProvider: () => {},
        onAddProvider: () => {},
      }),
    )
  })
  const row = container.querySelector('.group')
  const nameColumn = row?.children[1]
  const actions = row?.children[2]
  expect(row?.className).toContain('flex-wrap')
  expect(nameColumn?.className).toContain('flex-[1_1_2.5rem]')
  expect(actions?.className).toContain('ml-auto')
  expect(actions?.className).toContain('shrink-0')
  const headers = [...container.querySelectorAll('div.mb-4')]
  expect(headers.length).toBeGreaterThan(0)
  for (const header of headers) {
    expect(header.className).toContain('flex-wrap')
  }
})

it('uses the readable muted colour in light mode for provider addresses', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      createElement(HubProvidersList, {
        providers: [{ name: 'Work', url: 'https://work.example' }],
        onEditProvider: () => {},
        onDeleteProvider: () => {},
        onAddProvider: () => {},
      }),
    )
  })
  const address = [...container.querySelectorAll('p')].find(
    (node) => node.textContent === 'https://work.example',
  )
  const classes = (address?.getAttribute('class') ?? '').split(/\s+/)
  expect(classes).toContain('text-muted-foreground')
  expect(classes).toContain('dark:text-muted-foreground/70')
  expect(classes).not.toContain('text-muted-foreground/70')
})
