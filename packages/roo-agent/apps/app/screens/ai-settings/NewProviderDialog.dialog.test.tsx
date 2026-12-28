import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { providerTypeOptions } from '@/lib/llm-providers/providerTemplates'
import type { LlmProviderConfig, ProviderType } from '@/lib/llm-providers/types'
import {
  dialogState,
  fill,
  handlersOf,
  pressSubmit,
  removeDialog,
  showDialog,
} from '@/lib/testing/dialog-dom'

mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({ supports: () => true }),
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: 'http://127.0.0.1:1' }),
}))
let tested: LlmProviderConfig[]
mock.module('@/lib/llm-providers/testProvider', () => ({
  testProvider: async (provider: LlmProviderConfig) => {
    tested.push(provider)
    return { success: true, message: 'ok' }
  },
}))
// The two controls that need a real browser, reduced to what they report.
mock.module('@/components/ui/checkbox', () => ({ Checkbox: () => null }))
let choose: (value: string) => void
let effort: { value: string; choose: typeof choose }
const EFFORTS = ['default', 'low', 'medium', 'high']
mock.module('@/components/ui/select', () => ({
  Select: (props: { value: string; onValueChange: typeof choose }) => {
    if (providerTypeOptions.some(({ value }) => value === props.value)) {
      choose = props.onValueChange
    }
    if (EFFORTS.includes(props.value)) {
      effort = { value: props.value, choose: props.onValueChange }
    }
    return null
  },
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}))

const { act, createElement, useState } = await import('react')
const { NewProviderDialog } = await import('./NewProviderDialog')
const { getModelContextLength } = await import('./models')

const AUTOMATIC = 128000
const GPT_5_5 = getModelContextLength('openai', 'gpt-5.5') as number
const GPT_4O = getModelContextLength('openai', 'gpt-4o') as number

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
  values: Partial<LlmProviderConfig> = {},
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
    createdAt: 1,
    updatedAt: 1,
    ...values,
  })

const contextWindow = () =>
  Number(handlersOf(document.querySelector('input[name=contextWindow]')).value)

/** Picks a listed model, or uses `modelId` as typed when it is not listed. */
async function pickModel(modelId: string) {
  const picker = document.querySelector('button[aria-haspopup=dialog]')
  await act(async () => {
    handlersOf(picker).onClick({ defaultPrevented: false })
  })
  await act(async () => {
    handlersOf(document.querySelector('[cmdk-input]')).onChange({
      target: { value: modelId },
    })
  })
  const row = [...document.querySelectorAll('[cmdk-item]')].find((item) =>
    [modelId, `custom:${modelId}`].includes(
      item.getAttribute('data-value') ?? '',
    ),
  )
  await act(async () => {
    handlersOf(row).onClick({})
  })
}

const pickType = (type: ProviderType) => act(async () => choose(type))

beforeEach(() => {
  saves = []
  tested = []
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
    await edit('openai', 'gpt-4o', GPT_4O)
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

async function pressTest() {
  const button = [...document.querySelectorAll('button')].find(
    (each) => each.textContent === 'Test',
  )
  await act(async () => {
    await handlersOf(button).onClick({})
  })
}

describe('reasoning effort of an OpenAI-compatible provider', () => {
  const chooseEffort = (value: string) => act(async () => effort.choose(value))

  it('is the provider default until the user chooses one', async () => {
    await edit('openai-compatible', 'my-model', 8192)
    expect(effort.value).toBe('default')
    await pressTest()
    await pressSubmit()
    expect(tested[0]?.reasoningEffort).toBeUndefined()
    expect(saves[0]?.reasoningEffort).toBeUndefined()
  })

  it('is tested and saved as chosen', async () => {
    await edit('openai-compatible', 'my-model', 8192)
    await chooseEffort('high')
    expect(effort.value).toBe('high')
    await pressTest()
    await pressSubmit()
    expect(tested[0]?.reasoningEffort).toBe('high')
    expect(saves[0]?.reasoningEffort).toBe('high')
  })

  it('can be given back to the provider', async () => {
    await edit('openai-compatible', 'my-model', 8192, {
      reasoningEffort: 'low',
    })
    expect(effort.value).toBe('low')
    await chooseEffort('default')
    await pressSubmit()
    expect(saves[0]?.reasoningEffort).toBeUndefined()
  })

  it('starts as the default after switching to such a provider', async () => {
    await edit('openai', 'gpt-4o', GPT_4O)
    await pickType('openai-compatible')
    expect(effort.value).toBe('default')
  })
})

describe('temperature', () => {
  const field = () => {
    const input = document.querySelector('input[name=temperature]')
    return {
      value: handlersOf(input).value as unknown,
      placeholder: input?.getAttribute('placeholder'),
      disabled: input?.hasAttribute('disabled'),
      note: input?.parentElement?.querySelector('[data-slot=form-description]')
        ?.textContent,
    }
  }

  it('is left to the provider until the user types one', async () => {
    await edit('openai', 'gpt-4o', GPT_4O)
    expect(field()).toMatchObject({
      value: '',
      placeholder: 'Provider default',
      note: 'Empty: the provider’s default is used',
    })
    await pressTest()
    await pressSubmit()
    expect(tested[0]?.temperature).toBeUndefined()
    expect(saves[0]?.temperature).toBeUndefined()
  })

  it('is tested and saved as typed, also 0.2 and 0', async () => {
    for (const typed of ['0.2', '0']) {
      await edit('openai', 'gpt-4o', GPT_4O)
      await fill('temperature', typed)
      await pressTest()
      await pressSubmit()
      expect(tested.at(-1)?.temperature).toBe(Number(typed))
      expect(saves.at(-1)?.temperature).toBe(Number(typed))
      await removeDialog()
    }
    await edit('openai', 'gpt-4o', GPT_4O)
  })

  it('can be given back to the provider', async () => {
    await edit('openai', 'gpt-4o', GPT_4O, { temperature: 0.7 })
    expect(field().value).toBe(0.7)
    await fill('temperature', '')
    expect(field().value).toBe('')
    await pressSubmit()
    expect(saves[0]?.temperature).toBeUndefined()
  })

  it.each([
    ['anthropic', 'claude-sonnet-4-5'],
    ['anthropic', 'claude-of-tomorrow'],
    ['bedrock', 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ] as const)(
    'is not offered for a Claude model that thinks: %s %s',
    async (type, modelId) => {
      await edit(type, modelId, 8192, { temperature: 0.7 })
      expect(field()).toMatchObject({
        value: '',
        disabled: true,
        note: 'Not used: this model thinks before it answers',
      })
    },
  )
})

describe('context window when the model changes', () => {
  it('follows the model when it was filled in automatically', async () => {
    await edit('openai', 'gpt-5.5', GPT_5_5)
    await pickModel('gpt-4o')
    expect(contextWindow()).toBe(GPT_4O)
    await pickModel('gpt-5.5')
    expect(contextWindow()).toBe(GPT_5_5)
    await pickModel('my-qwen-8k')
    expect(contextWindow()).toBe(AUTOMATIC)
  })

  it('keeps a saved window the user chose for a model outside the catalog', async () => {
    await edit('lmstudio', 'my-llama-8k', 8192)
    await pickModel('my-qwen-8k')
    expect(contextWindow()).toBe(8192)

    await pressSubmit()
    expect(saves[0]).toMatchObject({
      modelId: 'my-qwen-8k',
      contextWindow: 8192,
    })
  })

  it('keeps a saved cap the new model allows', async () => {
    await edit('openai', 'gpt-5.5', 100000)
    await pickModel('gpt-4o')
    expect(contextWindow()).toBe(100000)
  })

  it('lowers a saved cap the new model does not allow', async () => {
    await edit('openai', 'gpt-5.5', 500000)
    await pickModel('gpt-4o')
    expect(contextWindow()).toBe(GPT_4O)
  })

  it('keeps a window typed in the open dialog', async () => {
    await edit('openai', 'gpt-5.5', GPT_5_5)
    await fill('contextWindow', '4096')
    await pickModel('gpt-4o')
    expect(contextWindow()).toBe(4096)
  })

  it('keeps a window typed for a new provider', async () => {
    await show()
    await fill('contextWindow', '4096')
    await pickModel('gpt-4o')
    expect(contextWindow()).toBe(4096)
  })

  it('fills in the window for a new provider', async () => {
    await show()
    await pickModel('gpt-5.5')
    expect(contextWindow()).toBe(GPT_5_5)
    await pickModel('my-qwen-8k')
    expect(contextWindow()).toBe(AUTOMATIC)
  })

  it('fills in the window of a template model', async () => {
    await show({ type: 'openai', modelId: 'gpt-5.5', contextWindow: 1000 })
    expect(contextWindow()).toBe(GPT_5_5)
  })

  it('follows the model again after Reset', async () => {
    await edit('openai', 'gpt-5.5', 100000)
    const reset = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Reset',
    )
    await act(async () => {
      handlersOf(reset).onClick({})
    })
    await pickModel('gpt-4o')
    expect(contextWindow()).toBe(GPT_4O)
  })

  it.each(['openai-compatible', 'ollama'] as const)(
    'follows a model typed after switching to %s',
    async (type) => {
      await edit('openai', 'gpt-5.5', GPT_5_5)
      await pickType(type)
      await fill('modelId', 'my-qwen-8k')
      expect(contextWindow()).toBe(AUTOMATIC)
    },
  )

  it('keeps a saved window after switching to a provider without a catalog', async () => {
    await edit('lmstudio', 'my-llama-8k', 8192)
    await pickType('ollama')
    await fill('modelId', 'my-qwen-8k')
    expect(contextWindow()).toBe(8192)
  })
})
