import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { act, type ReactNode, useState } from 'react'
import type { Root } from 'react-dom/client'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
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

const later: AcpAgent = { ...agent, id: 'a2', name: 'Later agent' }
const provider = {
  id: 'p1',
  name: 'Made-up provider',
  type: 'openai',
  modelId: 'm',
} as LlmProviderConfig

let agents: AcpAgent[] = []
let providers: LlmProviderConfig[] = []
let selected: { kind: 'llm' | 'acp'; id: string } | null = null
let jobs: { id: string; providerId?: string; deletedProviderName?: string }[] =
  []
let working: string[] = []
let toasts: { title: string; description?: string }[] = []
let removed: string[] = []
let removal: () => Promise<void> = async () => {}

mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgents: () => ({ agents, loading: false }),
  useWorkingAgentIds: (enabled: boolean) => (enabled ? working : []),
  useDeleteAcpAgent: () => ({
    mutateAsync: (id: string) => {
      removed.push(id)
      return removal()
    },
  }),
}))
mock.module('@/modules/schedules/schedules.hooks', () => ({
  useScheduledJobsQuery: () => ({ data: jobs }),
}))
mock.module('sonner', () => ({
  toast: {
    error: (title: string, options?: { description?: string }) => {
      toasts.push({ title, description: options?.description })
    },
  },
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
const rows = new Map<string, RowAction[]>()
mock.module('./ConfiguredTargetRow', () => ({
  rowMenuId: (id: string) => `menu-${id}`,
  ConfiguredTargetRow: ({
    id,
    actions,
  }: {
    id: string
    actions: RowAction[]
  }) => {
    rows.set(id, actions)
    return <button type="button" id={`menu-${id}`} />
  },
}))

let dialog: { open: boolean; onOpenChange: (open: boolean) => void }
let confirm: () => void = () => {}
let afterClose: (event: { preventDefault: () => void }) => void = () => {}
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
  AlertDialogContent: (props: {
    onCloseAutoFocus: typeof afterClose
    children: ReactNode
  }) => {
    afterClose = props.onCloseAutoFocus
    return <div>{props.children}</div>
  },
  AlertDialogDescription: Part,
  AlertDialogFooter: Part,
  AlertDialogHeader: Part,
  AlertDialogTitle: Part,
}))

const { createRoot } = await import('react-dom/client')
const { ConfiguredTargetsList } = await import('./ConfiguredTargetsList')
const { useCodingAgents } = await import('./coding-agents.hooks')

const noop = () => {}
let redraw: () => void = noop
function Page() {
  const [, setCount] = useState(0)
  redraw = () => setCount((count) => count + 1)
  return (
    <ConfiguredTargetsList
      providers={providers}
      coding={useCodingAgents()}
      selectedProviderId={selected?.kind === 'llm' ? selected.id : null}
      selectedAgentId={selected?.kind === 'acp' ? selected.id : null}
      testingProviderId={null}
      onSelectProvider={noop}
      onSelectAgent={noop}
      onTestProvider={noop}
      onEditProvider={noop}
      onDeleteProvider={async ({ id }) => {
        removed.push(id)
      }}
    />
  )
}

let root: Root
const text = () => document.body.textContent ?? ''
const deleteAction = (id = 'a1') =>
  rows.get(id)?.find((action) => action.label === 'Delete') as RowAction
const pressDeleteInMenu = (id?: string) =>
  act(async () => deleteAction(id).onSelect())
const pressDelete = () =>
  act(async () => {
    confirm()
    dialog.onOpenChange(false)
  })
/** The dialog is gone; Radix would now put the focus on nothing. */
const fadeOut = () => act(async () => afterClose({ preventDefault: noop }))

let focused: string | undefined
// linkedom has no focus of its own.
window.HTMLElement.prototype.focus = function (this: HTMLElement) {
  focused = this.id
}

beforeEach(async () => {
  removed = []
  removal = async () => {}
  providers = [provider]
  agents = [agent, later]
  selected = { kind: 'llm', id: 'p1' }
  jobs = []
  working = []
  toasts = []
  focused = undefined
  rows.clear()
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
      throw new TypeError('Failed to fetch')
    }
    await pressDeleteInMenu()
    await act(async () => {
      confirm()
      dialog.onOpenChange(false)
    })
    // A notification: the list can be longer than the window.
    expect(toasts).toEqual([
      {
        title: 'Couldn’t delete the agent',
        description: 'Roo’s local server didn’t answer. Please try again.',
      },
    ])
  })

  it('passes on the reason the server gives', async () => {
    removal = async () => {
      throw new Error('The database is locked')
    }
    await pressDeleteInMenu()
    await pressDelete()
    expect(toasts[0]?.description).toBe('The database is locked')
  })
})

describe('what the question says', () => {
  it('always says that the chats stay, and nothing that is not so', async () => {
    await pressDeleteInMenu()
    expect(text()).toContain('Your chats with it stay.')
    expect(text()).not.toContain('scheduled task')
    expect(text()).not.toContain('working now')
  })

  it('counts the scheduled tasks that use the agent', async () => {
    jobs = [
      { id: 'j1', providerId: 'a1' },
      { id: 'j2', providerId: 'a1' },
      { id: 'j3', providerId: 'a2' },
      { id: 'j4' },
    ]
    await pressDeleteInMenu()
    expect(text()).toContain(
      '2 scheduled tasks use it and won’t run until you choose another agent.',
    )
    await pressDeleteInMenu('a2')
    expect(text()).toContain(
      '1 scheduled task uses it and won’t run until you choose another agent.',
    )
  })

  it('names what the tasks that follow the default will use', async () => {
    jobs = [
      { id: 'j1' },
      { id: 'j2' },
      { id: 'j3', providerId: 'p1' },
      { id: 'j4', deletedProviderName: 'Gone before' },
    ]
    // The first agent of the list, as in Settings and in new chats, also when
    // another one was changed later.
    agents = [agent, { ...later, updatedAt: 2 }]
    await act(async () => redraw())
    await pressDeleteInMenu('p1')
    expect(text()).toContain(
      '1 scheduled task uses it and won’t run until you choose another model.',
    )
    expect(text()).toContain(
      '2 scheduled tasks use your default AI. They will use Made-up agent from now on.',
    )

    // Not the default, so nothing changes for them.
    await pressDeleteInMenu('a1')
    expect(text()).not.toContain('scheduled task')
  })

  it('names the first model when the default agent is deleted', async () => {
    jobs = [{ id: 'j1' }]
    selected = { kind: 'acp', id: 'a1' }
    await act(async () => redraw())
    await pressDeleteInMenu('a1')
    expect(text()).toContain(
      '1 scheduled task uses your default AI. It will use Made-up provider from now on.',
    )
    expect(text()).not.toContain('won’t run')
  })

  it('says that all those tasks wait when no other one is left', async () => {
    jobs = [{ id: 'j1' }, { id: 'j2', providerId: 'a1' }]
    providers = []
    agents = [agent]
    // Nothing is marked as the default: the only one there is counts as it.
    selected = null
    await act(async () => redraw())
    await pressDeleteInMenu('a1')
    expect(text()).toContain(
      '2 scheduled tasks use it and won’t run until you choose another agent.',
    )
    expect(text()).not.toContain('default AI')
  })

  it('keeps its text while it fades out after the delete', async () => {
    jobs = [{ id: 'j1' }]
    await pressDeleteInMenu('p1')
    const before = text()
    expect(before).toContain('It will use Made-up agent from now on.')
    await pressDelete()
    providers = []
    selected = null
    await act(async () => redraw())
    expect(text()).toBe(before)
  })

  it('says that an agent working now will be stopped', async () => {
    working = ['a2']
    await pressDeleteInMenu('a2')
    expect(text()).toContain('It is working now and will be stopped.')
    await pressDeleteInMenu('a1')
    expect(text()).not.toContain('working now')
  })

  it('tells the same about a provider', async () => {
    jobs = [{ id: 'j1', providerId: 'p1' }]
    await pressDeleteInMenu('p1')
    expect(text()).toContain('Delete Provider')
    expect(text()).toContain('delete "Made-up provider"?')
    expect(text()).toContain(
      '1 scheduled task uses it and won’t run until you choose another model.',
    )
    expect(text()).toContain('Your chats with it stay.')
    await pressDelete()
    expect(removed).toEqual(['p1'])
  })
})

describe('the keyboard focus after the question', () => {
  for (const id of ['a1', 'p1']) {
    it(`goes back to the menu it came from when nothing is deleted (${id})`, async () => {
      await pressDeleteInMenu(id)
      await act(async () => dialog.onOpenChange(false))
      await fadeOut()
      expect(focused).toBe(`menu-${id}`)
    })
  }

  it('goes to the next row when the row went before the question', async () => {
    await pressDeleteInMenu('a1')
    await pressDelete()
    agents = [later]
    await act(async () => redraw())
    await fadeOut()
    expect(focused).toBe('menu-a2')
  })

  it('goes to the next row when the row goes after the question', async () => {
    await pressDeleteInMenu('a1')
    await pressDelete()
    await fadeOut()
    expect(focused).toBe('menu-a1')
    agents = [later]
    await act(async () => redraw())
    expect(focused).toBe('menu-a2')
  })

  it('goes to the row before it when it was the last', async () => {
    await pressDeleteInMenu('a2')
    await pressDelete()
    agents = [agent]
    await act(async () => redraw())
    await fadeOut()
    expect(focused).toBe('menu-a1')
  })
})
