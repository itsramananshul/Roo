import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, createElement, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const addServer = mock(() => {})
const toastError = mock(() => {})
const trigger = mock(async () => ({ success: true, serverName: 'Notion' }))

mock.module('sonner', () => ({
  toast: { error: toastError, success: () => {} },
}))
mock.module('@/lib/mcp/mcpServerStorage', () => ({
  useMcpServers: () => ({
    servers: [],
    addServer,
    removeServer: () => {},
  }),
}))
mock.module('@/modules/mcp/add-managed-server.hooks', () => ({
  useAddManagedServer: () => ({ trigger }),
}))
mock.module('@/modules/mcp/remove-managed-server.hooks', () => ({
  useRemoveManagedServer: () => ({ trigger }),
}))
mock.module('@/modules/mcp/submit-api-key.hooks', () => ({
  useSubmitApiKey: () => ({ trigger: async () => ({}), isMutating: false }),
}))
mock.module('@/modules/mcp/sync-remote-integrations.hooks', () => ({
  useSyncRemoteIntegrations: () => {},
}))
mock.module('@/modules/mcp/user-integrations.hooks', () => ({
  useGetUserMCPIntegrations: () => ({
    data: { integrations: [], count: 0 },
    isLoading: false,
    mutate: () => {},
  }),
}))
mock.module('@/modules/mcp/managed-mcp-servers.hooks', () => ({
  useGetMCPServersList: () => ({
    data: { servers: [{ name: 'Notion', description: 'Notes' }] },
    isLoading: false,
  }),
}))
mock.module('@/components/mcp/ApiKeyDialog', () => ({
  ApiKeyDialog: () => null,
}))
mock.module('@/components/mcp/McpServerIcon', () => ({
  McpServerIcon: () => null,
}))
mock.module('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: ReactNode }) =>
    createElement('div', null, children),
  PopoverTrigger: ({ children }: { children: ReactNode }) =>
    createElement('div', null, children),
  PopoverContent: ({ children }: { children: ReactNode }) =>
    createElement('div', null, children),
}))
mock.module('@/components/ui/command', () => ({
  Command: ({ children }: { children: ReactNode }) =>
    createElement('div', null, children),
  CommandInput: () => null,
  CommandList: ({ children }: { children: ReactNode }) =>
    createElement('div', null, children),
  CommandEmpty: () => null,
  CommandGroup: ({ children }: { children: ReactNode }) =>
    createElement('div', null, children),
  CommandItem: ({
    children,
    onSelect,
  }: {
    children: ReactNode
    onSelect?: () => void
  }) =>
    createElement('button', { type: 'button', onClick: onSelect }, children),
  stopCommandEnter: () => {},
}))

const { createRoot } = await import('react-dom/client')
const { AppSelector } = await import('./AppSelector')

let root: Root

beforeEach(() => {
  addServer.mockClear()
  toastError.mockClear()
  trigger.mockClear()
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

describe('AppSelector', () => {
  it('does not add an app when the server gives no sign-in address', async () => {
    await act(async () => {
      root.render(
        createElement(AppSelector, null, createElement('span', null, 'Apps')),
      )
    })
    const notion = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Notion'),
    )
    expect(notion).toBeDefined()
    await act(async () => {
      notion?.dispatchEvent(new window.Event('click', { bubbles: true }))
      await Bun.sleep(20)
    })
    expect(addServer).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith('Failed to add app: Notion')
  })
})
