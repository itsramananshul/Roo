import { expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AskUserRequest } from '@/modules/ask-user/ask-user.api'
import { ASK_USER_QUERY_KEYS } from '@/modules/ask-user/ask-user.hooks'

const run = (id: string, status: string) => ({
  id,
  jobId: 'job-1',
  status,
  startedAt: '2026-01-01T00:00:00.000Z',
})

mock.module('@/modules/schedules/schedules.hooks', () => ({
  useScheduledJobs: () => ({ jobs: [] }),
  useScheduledJobRuns: () => ({
    jobRuns: [run('run-1', 'running'), run('run-2', 'running')],
  }),
}))

const { ScheduledTaskResults } = await import('./ScheduledTaskResults')

it('says in the results which run waits for an answer', () => {
  const question: AskUserRequest = {
    id: 'question-1',
    conversationId: 'chat-1',
    scheduledRunId: 'run-1',
    kind: 'question',
    question: 'Which account?',
    choices: [],
    createdAt: 1,
  }
  const client = new QueryClient()
  client.setQueryData([...ASK_USER_QUERY_KEYS.pending, true], [question])
  const noop = () => {}
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ScheduledTaskResults, {
        onViewRun: noop,
        onCancelRun: noop,
        onRetryRun: noop,
      }),
    ),
  )
  expect(html.match(/Waiting for your answer/g)).toHaveLength(1)
  expect(html).toContain('Which account?')
})
