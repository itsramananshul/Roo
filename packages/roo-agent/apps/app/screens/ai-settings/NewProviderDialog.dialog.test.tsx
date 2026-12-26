import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { LlmProviderConfig, ProviderType } from '@/lib/llm-providers/types'
import {
  dialogState,
  fill,
  pressSubmit,
  removeDialog,
  showDialog,
} from '@/lib/testing/dialog-dom'

mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({ supports: () => true }),
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: undefined }),
}))
// The two controls that need a real browser, reduced to what they report.
mock.module('@/components/ui/checkbox', () => ({ Checkbox: () => null }))
mock.module('@/components/ui/select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}))

const { act, createElement, useState } = await import('react')
const { NewProviderDialog } = await import('./NewProviderDialog')

let saves: LlmProviderConfig[]
let save: () => Promise<void>

function Page({ values }: { values?: Partial<LlmProviderConfig> }) {
  const [open, setOpen] = useState(true)
  return createElement(NewProviderDialog, {
    open,
    onOpenChange: setOpen,
    initialValues: values,
    onSave: (provider) => {
      saves.push(provider)
      return save()
    },
  })
}

const show = (values?: Partial<LlmProviderConfig>) =>
  showDialog(createElement(Page, { values }))

const edit = (
  type: ProviderType,
  modelId: string,
  contextWindow: number,
): Promise<void> =>
  show({
    id: 'saved',
    type,
    name: 'Work',
    baseUrl: 'http://localhost:1234/v1',
    modelId,
    contextWindow,
    hasApiKey: true,
    supportsImages: false,
    temperature: 0.2,
    createdAt: 1,
    updatedAt: 1,
  })

beforeEach(() => {
  saves = []
  save = async () => {}
})
afterEach(removeDialog)

describe('pressing Save twice', () => {
  const ollama = {
    type: 'ollama' as const,
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    modelId: 'llama3.2',
  }

  it('adds one provider when the save was quick', async () => {
    await show(ollama)
    await fill('name', 'New name')

    await pressSubmit()
    expect(dialogState()).toBe('closed')
    await pressSubmit()

    expect(saves.map(({ name }) => name)).toEqual(['New name'])
  })

  it('adds one provider while the save is still running', async () => {
    let finish = () => {}
    save = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    await show(ollama)

    await pressSubmit()
    expect(dialogState()).toBe('open')
    await pressSubmit()
    await act(async () => finish())

    expect(saves).toHaveLength(1)
    expect(dialogState()).toBe('closed')
  })

  it('keeps an edit', async () => {
    await edit('openai', 'gpt-4o', 128000)
    await fill('name', 'New name')

    await pressSubmit()
    await pressSubmit()

    expect(saves.map(({ name }) => name)).toEqual(['New name'])
  })

  it('can save again after a refused save', async () => {
    save = () => Promise.reject(new Error('offline'))
    await show(ollama)
    await pressSubmit()
    expect(dialogState()).toBe('open')

    save = async () => {}
    await pressSubmit()

    expect(saves).toHaveLength(2)
    expect(dialogState()).toBe('closed')
  })
})
