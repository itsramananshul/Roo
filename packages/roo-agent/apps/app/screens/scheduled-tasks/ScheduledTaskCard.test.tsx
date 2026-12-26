import { beforeEach, expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ScheduledJob } from './types'

let providers: { data?: unknown[]; isSuccess: boolean }
let agents: { agents: unknown[]; settled: boolean }

mock.module('@/modules/llm-providers/llm-providers.hooks', () => ({
  useProvidersQuery: () => providers,
}))
mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgents: () => agents,
}))
mock.module('@/modules/schedules/schedules.hooks', () => ({
  useScheduledJobRuns: () => ({ jobRuns: [] }),
}))
mock.module('@/components/chat/ChatProviderSelector', () => ({
  ProviderOptionIcon: () => null,
}))

const { ScheduledTaskCard } = await import('./ScheduledTaskCard')

const job: ScheduledJob = {
  id: 'job-1',
  name: 'Morning brief',
  query: 'Summarise my mail',
  scheduleType: 'daily',
  scheduleTime: '09:00',
  enabled: true,
  providerId: 'agent-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const noop = () => {}
const card = () =>
  renderToStaticMarkup(
    createElement(ScheduledTaskCard, {
      job,
      onEdit: noop,
      onDelete: noop,
      onToggle: noop,
      onRun: noop,
      onViewRun: noop,
      onCancelRun: noop,
      onRetryRun: noop,
    }),
  )

beforeEach(() => {
  providers = { data: [], isSuccess: true }
  agents = { agents: [], settled: true }
})

it('names the coding agent a task runs on', () => {
  agents.agents = [{ id: 'agent-1', name: 'My Codex', type: 'codex' }]
  expect(card()).toContain('My Codex')
  expect(card()).not.toContain('Provider unavailable')
})

it('says the provider is unavailable when it was deleted', () => {
  expect(card()).toContain('Provider unavailable')
})

it('does not call it unavailable before both lists have loaded', () => {
  agents.settled = false
  expect(card()).not.toContain('Provider unavailable')
  agents.settled = true
  providers = { data: undefined, isSuccess: false }
  expect(card()).not.toContain('Provider unavailable')
})
