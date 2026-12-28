import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { createElement, type FC } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { LlmProviderConfig } from '@/lib/llm-providers/types'
import type { AcpAgent } from '@/modules/agents/acp-agent-types'

mock.module('@/components/agents/AdapterIcon', () => ({
  AdapterIcon: () => createElement('span', { 'data-icon': 'adapter' }),
  adapterLabel: (type: string) => (type === 'codex' ? 'Codex' : 'Claude'),
}))
mock.module('@/components/agents/agent-brand-marks', () => ({
  BRAND_MARKS: {},
  agentBrandKey: () => undefined,
}))
mock.module('@/lib/llm-providers/providerIcons', () => ({
  ProviderIcon: () => createElement('span', { 'data-icon': 'provider' }),
}))

// The delete question reads these; it stays closed here.
mock.module('@/modules/agents/agents.hooks', () => ({
  useWorkingAgentIds: () => [],
}))
mock.module('@/modules/schedules/schedules.hooks', () => ({
  useScheduledJobsQuery: () => ({ data: [] }),
}))

let ConfiguredTargetsList: FC<
  import('./ConfiguredTargetsList').ConfiguredTargetsListProps
>

beforeAll(async () => {
  ConfiguredTargetsList = (await import('./ConfiguredTargetsList'))
    .ConfiguredTargetsList
})

const anthropic = {
  id: 'anthropic-1',
  name: 'Anthropic',
  type: 'anthropic',
  modelId: 'claude-sonnet-4-6',
} as LlmProviderConfig

const custom = {
  id: 'p1',
  name: 'My OpenAI',
  type: 'openai',
  modelId: 'gpt-5.5',
  baseUrl: 'https://api.openai.com/v1',
} as LlmProviderConfig

const agent: AcpAgent = {
  id: 'a1',
  name: 'Review agent',
  type: 'codex',
  modelId: 'gpt-5.5',
  reasoningEffort: 'medium',
  createdAt: 1,
  updatedAt: 1,
}

const coding = {
  agents: [agent],
  deletingAgentId: null,
  handleDelete: () => {},
} as unknown as import('./coding-agents.hooks').CodingAgentsController

function render(
  props: Partial<
    import('./ConfiguredTargetsList').ConfiguredTargetsListProps
  > = {},
) {
  return renderToStaticMarkup(
    createElement(ConfiguredTargetsList, {
      providers: [anthropic, custom],
      coding,
      selectedProviderId: 'anthropic-1',
      selectedAgentId: null,
      testingProviderId: null,
      onSelectProvider: () => {},
      onSelectAgent: () => {},
      onTestProvider: () => {},
      onEditProvider: () => {},
      onDeleteProvider: () => {},
      ...props,
    }),
  )
}

describe('ConfiguredTargetsList', () => {
  it('renders providers and agents in one list', () => {
    const html = render()
    expect(html).toContain('Anthropic')
    expect(html).toContain('My OpenAI')
    expect(html).toContain('Review agent')
  })

  it('keeps the brand icons for each kind of target', () => {
    const html = render()
    expect(html).toContain('data-icon="provider"')
    expect(html).toContain('data-icon="adapter"')
  })

  it('describes an agent by adapter, model and effort', () => {
    expect(render()).toContain('Codex · gpt-5.5 · medium')
  })

  it('describes a configured provider by model and base url', () => {
    expect(render()).toContain('gpt-5.5 · https://api.openai.com/v1')
  })

  // One radio group across providers and agents, so the browser enforces a
  // single default and arrow keys move between every target.
  it('puts every target in one radio group', () => {
    const html = render()
    const radios = html.match(/name="default-provider"/g) ?? []
    expect(radios).toHaveLength(3)
  })

  it('marks exactly one row as default', () => {
    const html = render()
    expect((html.match(/Default</g) ?? []).length).toBe(1)
    expect((html.match(/checked=""/g) ?? []).length).toBe(1)
  })

  it('moves the default marker when an agent is selected instead', () => {
    const html = render({ selectedProviderId: null, selectedAgentId: 'a1' })
    const defaultRow = html.slice(html.indexOf('Review agent'))
    expect(defaultRow).toContain('Default<')
  })

  it('offers an actions menu for every target', () => {
    const html = render()
    expect(html).toContain('aria-label="Actions for Anthropic"')
    expect(html).toContain('aria-label="Actions for My OpenAI"')
    expect(html).toContain('aria-label="Actions for Review agent"')
  })

  // Asserting utility classes rather than layout because the reserved width
  // only exists once CSS is applied, which static markup cannot show. The
  // guard is here because dropping these turns the row back into 220px of
  // reserved trailing slots with nothing left for the name on a narrow pane.
  it('does not reserve the trailing slots on a narrow pane', () => {
    const html = render()
    expect(html).toContain('hidden w-[72px] shrink-0 justify-start sm:flex')
    expect(html).toContain('flex shrink-0 justify-end sm:w-[116px]')
  })

  // The radio is sr-only, so without a ring on the row a keyboard user cannot
  // see where they are, least of all on the row that is already the default.
  it('shows keyboard focus on every row, including the default one', () => {
    const html = render()
    expect(html).toContain('has-[:focus-visible]:ring-2')
    expect(html).toContain('has-[:focus-visible]:ring-inset')
    expect(html).toContain('has-[:focus-visible]:ring-ring')
  })

  // In a 250 CSS px wide window the name cannot share a line with both the
  // Default badge and the actions menu; the two move below it together.
  it('keeps a readable name and lets the default badge and menu wrap below it', () => {
    const html = render()
    expect(html).toContain('flex-wrap')
    expect(html).toContain('flex-[1_1_10rem]')
    expect(html).toContain('ml-auto flex shrink-0 items-center gap-3')
  })
})
