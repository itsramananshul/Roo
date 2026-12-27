import { expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window: Object.assign(window, {
    getComputedStyle: () => ({ direction: 'ltr' }),
  }),
  document,
  HTMLElement: window.HTMLElement,
  HTMLIFrameElement: window.HTMLIFrameElement ?? class {},
  Node: window.Node,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
})
mock.module('@/components/mcp/McpServerIcon', () => ({
  McpServerIcon: () => null,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { AvailableManagedServers } = await import('./AvailableManagedServers')

it('starts adding an app only once while the first click waits', async () => {
  let finish: () => void = () => {}
  let calls = 0
  const onAddServer = () => {
    calls += 1
    return new Promise<void>((resolve) => {
      finish = resolve
    })
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(AvailableManagedServers, {
        availableServers: [{ name: 'Slack', description: 'Chat' }],
        onAddServer,
      }),
    ),
  )
  const slack = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Slack'),
  )
  if (!slack) throw new Error('Slack button missing')
  await act(async () => {
    slack.click()
    slack.click()
  })
  expect(calls).toBe(1)
  await act(async () => {
    finish()
    await Promise.resolve()
  })
  await act(async () => root.unmount())
})
