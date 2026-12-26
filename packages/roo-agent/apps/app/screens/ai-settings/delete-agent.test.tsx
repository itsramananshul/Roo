import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import type { AcpAgent } from '@/modules/agents/acp-agent-types'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  HTMLIFrameElement: window.HTMLIFrameElement ?? class {},
  IS_REACT_ACT_ENVIRONMENT: true,
})

const agent: AcpAgent = {
  id: 'a1',
  name: 'Made-up agent',
  type: 'custom',
  createdAt: 1,
  updatedAt: 1,
}

let removed: string[] = []
let removal: () => Promise<void> = async () => {}

mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgents: () => ({ agents: [agent], loading: false }),
  useDeleteAcpAgent: () => ({
    mutateAsync: (id: string) => {
      removed.push(id)
      return removal()
    },
  }),
}))
mock.module('@/components/agents/AdapterIcon', () => ({
  AdapterIcon: () => null,
  adapterLabel: () => 'Custom',
}))
mock.module('@/components/agents/agent-brand-marks', () => ({
  BRAND_MARKS: {},
  agentBrandKey: () => undefined,
}))
mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => null,
}))

// The row's menu and the dialog are Radix parts that need a real browser. What
// they do is stood in for here: the row runs an action, and the dialog stays
// drawn after it closes, as Radix does while it fades out.
interface RowAction {
  label: string
  onSelect: () => void
  disabled?: boolean
}
let rowActions: RowAction[] = []
mock.module('./ConfiguredTargetRow', () => ({
  ConfiguredTargetRow: ({ actions }: { actions: RowAction[] }) => {
    rowActions = actions
    return null
  },
}))

let dialog: { open: boolean; onOpenChange: (open: boolean) => void }
let confirm: () => void = () => {}
const Part = ({ children }: { children?: ReactNode }) => <div>{children}</div>
mock.module('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({
    children,
    ...props
  }: typeof dialog & { children: ReactNode }) => {
    dialog = props
    return <section>{children}</section>
  },
  AlertDialogAction: (props: { onClick: () => void; children: ReactNode }) => {
    confirm = props.onClick
    return <div>{props.children}</div>
  },
  AlertDialogCancel: Part,
  AlertDialogContent: Part,
  AlertDialogDescription: Part,
  AlertDialogFooter: Part,
  AlertDialogHeader: Part,
  AlertDialogTitle: Part,
}))

const { createRoot } = await import('react-dom/client')
const { ConfiguredTargetsList } = await import('./ConfiguredTargetsList')
const { useCodingAgents } = await import('./coding-agents.hooks')

const noop = () => {}
function Page() {
  return (
    <ConfiguredTargetsList
      providers={[]}
      coding={useCodingAgents()}
      selectedProviderId={null}
      selectedAgentId={null}
      testingProviderId={null}
      onSelectProvider={noop}
      onSelectAgent={noop}
      onTestProvider={noop}
      onEditProvider={noop}
      onDeleteProvider={noop}
    />
  )
}

let root: Root
const text = () => document.body.textContent ?? ''
const deleteAction = () =>
  rowActions.find((action) => action.label === 'Delete') as RowAction
const pressDeleteInMenu = () => act(async () => deleteAction().onSelect())

beforeEach(async () => {
  removed = []
  removal = async () => {}
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
  await act(async () => root.render(<Page />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

describe('deleting an agent', () => {
  it('asks first, naming the agent', async () => {
    await pressDeleteInMenu()
    expect(removed).toEqual([])
    expect(dialog.open).toBe(true)
    expect(text()).toContain('Delete Agent')
    expect(text()).toContain('delete "Made-up agent"?')
  })

  it('deletes nothing when the question is closed', async () => {
    await pressDeleteInMenu()
    await act(async () => dialog.onOpenChange(false))
    expect(dialog.open).toBe(false)
    expect(removed).toEqual([])
  })

  it('deletes once, even on a double click', async () => {
    await pressDeleteInMenu()
    const click = () =>
      act(async () => {
        confirm()
        dialog.onOpenChange(false)
      })
    await click()
    await click()
    expect(removed).toEqual(['a1'])
  })

  it('cannot be asked again while the agent is being deleted', async () => {
    let finish = noop
    removal = () => new Promise((resolve) => (finish = resolve))
    await pressDeleteInMenu()
    await act(async () => {
      confirm()
      dialog.onOpenChange(false)
    })
    expect(deleteAction().disabled).toBe(true)
    await act(async () => finish())
    expect(deleteAction().disabled).toBe(false)
  })

  it('says so when the agent could not be deleted', async () => {
    removal = async () => {
      throw new Error('Failed to fetch')
    }
    await pressDeleteInMenu()
    await act(async () => {
      confirm()
      dialog.onOpenChange(false)
    })
    expect(text()).toContain('Couldn’t delete "Made-up agent": Failed to fetch')
  })
})
