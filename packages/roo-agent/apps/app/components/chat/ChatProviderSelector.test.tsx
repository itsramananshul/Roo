import { describe, expect, it, mock } from 'bun:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  getProviderSearchValue,
  getProviderSubtitle,
  groupProviderOptions,
} from './ChatProviderSelector.helpers'
import type { Provider } from './chatComponentTypes'

const options: Provider[] = [
  { kind: 'llm', id: 'openai-1', name: 'OpenAI', type: 'openai' },
  {
    kind: 'llm',
    id: 'anthropic-sonnet',
    name: 'Anthropic Sonnet',
    type: 'anthropic',
  },
  {
    kind: 'acp',
    id: 'agent-claude-review',
    name: 'Review Bot',
    type: 'acp',
    adapterName: 'Claude Code',
    modelLabel: 'Haiku',
    modelControl: 'best-effort',
  },
  {
    kind: 'acp',
    id: 'agent-codex-browser',
    name: 'Browser Driver',
    type: 'acp',
    adapterName: 'Codex',
    modelLabel: 'GPT-5.5',
    modelControl: 'runtime-supported',
  },
]

describe('groupProviderOptions', () => {
  it('groups normal providers separately from created agents', () => {
    expect(groupProviderOptions(options)).toEqual([
      {
        key: 'llm',
        label: 'Roo agent + your LLM',
        options: [options[0], options[1]],
      },
      {
        key: 'acp',
        label: '3p agents',
        options: [options[2], options[3]],
      },
    ])
  })
})

describe('getProviderSearchValue', () => {
  it('matches created-agent group labels and item labels', () => {
    expect(getProviderSearchValue(options[2], '3p agents')).toContain(
      '3p agents',
    )
    expect(getProviderSearchValue(options[2], '3p agents')).toContain(
      'Review Bot',
    )
    expect(getProviderSearchValue(options[2], '3p agents')).toContain(
      'Claude Code',
    )
  })
})

describe('getProviderSubtitle', () => {
  it('describes created-agent runtime context without model-target copy', () => {
    expect(getProviderSubtitle(options[2])).toBe(
      'Claude Code · Haiku · best effort',
    )
    expect(getProviderSubtitle(options[3])).toBe('Codex · GPT-5.5')
    expect(getProviderSubtitle(options[0])).toBeUndefined()
  })
})

mock.module('@/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) => children,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => children,
  PopoverContent: ({
    children,
    ...props
  }: {
    children?: ReactNode
    className?: string
  }) => createElement('div', props, children),
}))
mock.module('@/components/ui/command', () => ({
  Command: ({ children }: { children?: ReactNode }) => children,
  CommandInput: (props: { placeholder?: string }) =>
    createElement('input', props),
  CommandList: ({ children }: { children?: ReactNode }) => children,
  CommandGroup: ({ children }: { children?: ReactNode }) => children,
  CommandItem: ({ children }: { children?: ReactNode }) => children,
  CommandEmpty: ({ children }: { children?: ReactNode }) => children,
  stopCommandEnter: () => {},
}))
mock.module('@/modules/agents/scan-refresh.hooks', () => ({
  useProviderModelStatus: () => ({ data: [] }),
}))
mock.module('@/components/agents/ScanRefreshButton', () => ({
  ScanRefreshButton: () => null,
}))
mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => null,
}))
mock.module('@/components/agents/agent-brand-marks', () => ({
  BRAND_MARKS: {},
}))

const { ChatProviderSelector } = await import('./ChatProviderSelector')

describe('ChatProviderSelector in a narrow panel', () => {
  it('caps the provider list at the panel width', () => {
    const html = renderToStaticMarkup(
      createElement(
        ChatProviderSelector,
        {
          providers: [options[0] as Provider],
          selectedProvider: null,
          onSelectProvider: () => {},
        },
        createElement('button', { type: 'button' }, 'Pick'),
      ),
    )
    expect(html).toContain('max-w-[calc(100vw-16px)]')
  })
})
