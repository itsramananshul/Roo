import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

let refineImpl: (params: { prompt: string; name: string }) => Promise<string>

mock.module('@/lib/schedules/refine-prompt', () => ({
  refinePrompt: (params: { prompt: string; name: string }) =>
    refineImpl(params),
}))
mock.module('@/modules/llm-providers/llm-providers.hooks', () => ({
  useLlmProviders: () => ({
    providers: [],
    storedDefaultTargetId: null,
    isLoading: false,
    isUnavailable: false,
  }),
}))
mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgents: () => ({ agents: [], settled: true }),
}))
mock.module('@/components/chat/ChatProviderSelector', () => ({
  ChatProviderSelector: () => null,
  ProviderOptionIcon: () => null,
}))
mock.module('@/components/ui/select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: () => null }))

const { act, createElement } = await import('react')
const { handlersOf, removeDialog, showDialog } = await import(
  '@/lib/testing/dialog-dom'
)
const { NewScheduledTaskDialog } = await import('./NewScheduledTaskDialog')

async function show() {
  await showDialog(
    createElement(NewScheduledTaskDialog, {
      open: true,
      onOpenChange: () => {},
      onSave: async () => {},
    }),
  )
}

function field(name: string): HTMLInputElement | HTMLTextAreaElement {
  const element = document.querySelector(`[name=${name}]`)
  if (!element) throw new Error(`missing field ${name}`)
  return element as HTMLInputElement | HTMLTextAreaElement
}

async function setField(name: string, value: string) {
  await act(async () => {
    handlersOf(field(name)).onChange({
      target: { name, value },
      type: 'change',
    })
  })
}

async function pressRewrite() {
  const button = [...document.querySelectorAll('button')].find((element) =>
    element.textContent?.includes('Rewrite with AI'),
  )
  if (!button) throw new Error('missing Rewrite with AI button')
  await act(async () => {
    handlersOf(button).onClick({})
  })
}

async function finishRefine(value: string) {
  await act(async () => {
    pendingResolve(value)
    await new Promise((done) => setTimeout(done, 0))
  })
}

let pendingResolve: (value: string) => void = () => {}

beforeEach(() => {
  pendingResolve = () => {}
  refineImpl = () =>
    new Promise((resolve) => {
      pendingResolve = resolve
    })
  Object.assign(globalThis.HTMLElement.prototype, {
    focus(this: HTMLElement) {
      Object.assign(document, { activeElement: this })
    },
    select() {},
  })
  Object.assign(document, {
    execCommand: (_command: string, _ui: string, value: string): boolean => {
      const element = document.activeElement as HTMLTextAreaElement | null
      if (element?.tagName === 'TEXTAREA') {
        element.value = value
        handlersOf(element).onChange?.({
          target: element,
          currentTarget: element,
          type: 'input',
        })
      }
      return true
    },
  })
})

afterEach(removeDialog)

describe('Rewrite with AI in the task dialog', () => {
  it('keeps text typed into the prompt while the rewrite is running', async () => {
    await show()
    await setField('query', 'check my mail')
    await pressRewrite()
    const added = 'check my mail and ALSO write down every invoice number'
    await setField('query', added)
    await finishRefine('Open mail.example.com and list new messages.')

    expect(field('query').value).toBe(added)
    const undo = [...document.querySelectorAll('button')].find((element) =>
      element.textContent?.includes('Undo rewrite'),
    )
    expect(undo).toBeUndefined()
  })

  it('gives focus back to the field the user was typing in', async () => {
    await show()
    await setField('query', 'check my mail')
    await pressRewrite()
    const nameInput = field('name') as HTMLInputElement
    nameInput.focus()
    expect(document.activeElement === nameInput).toBe(true)
    await setField('name', 'My morning ma')
    await finishRefine('Open mail.example.com and list new messages.')

    expect(field('query').value).toBe(
      'Open mail.example.com and list new messages.',
    )
    expect(document.activeElement === nameInput).toBe(true)
    expect(field('name').value).toBe('My morning ma')
  })
})
