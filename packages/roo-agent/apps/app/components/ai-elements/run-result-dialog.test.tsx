import { expect, it, mock } from 'bun:test'
import { createElement, type FC, type PropsWithChildren } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ScheduledJobRun } from '@/lib/schedules/scheduleTypes'
import type { AskUserRequest } from '@/modules/ask-user/ask-user.api'

// The real one draws into the page's body, which a static render has not.
const Part: FC<PropsWithChildren> = ({ children }) => children
mock.module('@/components/ui/dialog', () => ({
  Dialog: Part,
  DialogContent: Part,
  DialogDescription: Part,
  DialogFooter: Part,
  DialogHeader: Part,
  DialogTitle: Part,
}))

let questions: AskUserRequest[] = []
mock.module('@/modules/ask-user/ask-user.hooks', () => ({
  useScheduledRunQuestions: () => questions,
  useAnswerQuestion: () => ({ isPending: false, mutate: () => {} }),
  usePendingQuestions: () => ({ data: questions }),
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => ({}),
}))
mock.module('@/modules/chat/conversation-runs.hooks', () => ({
  useRunningConversations: () => ({ data: [] }),
}))

const BASE = 'http://127.0.0.1:9100'
const realQueries = await import('@/modules/chat/chat-platform-queries')
mock.module('@/modules/chat/chat-platform-queries', () => ({
  ...realQueries,
  useAgentBaseUrl: () => BASE,
}))

const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { rawFileUrl } = await import('@/modules/chat/message-previews')
const { RunResultDialog } = await import('./run-result-dialog')

const NOTICE = 'Roo downloaded `setup.exe`'

const show = (overrides: Partial<ScheduledJobRun>) =>
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(RunResultDialog, {
        run: {
          id: 'run-1',
          jobId: 'job-1',
          startedAt: '2026-01-01T00:00:00.000Z',
          completedAt: '2026-01-01T00:01:00.000Z',
          status: 'completed',
          ...overrides,
        },
        onOpenChange: () => {},
      }),
    ),
  )

it('shows what Roo told after the end below the result', () => {
  const html = show({ result: 'the report', notices: [NOTICE] })
  expect(html.indexOf('the report')).toBeGreaterThan(-1)
  expect(html.indexOf('setup.exe')).toBeGreaterThan(html.indexOf('the report'))
})

it('shows it below the error of a run that failed or was stopped', () => {
  const html = show({
    status: 'failed',
    result: 'Cancelled by user',
    error: 'Cancelled by user',
    notices: [NOTICE],
  })
  expect(html.split('Cancelled by user')).toHaveLength(2)
  expect(html.indexOf('setup.exe')).toBeGreaterThan(
    html.indexOf('Cancelled by user'),
  )
})

it('puts no backticks around a file name', () => {
  const html = show({ result: NOTICE })
  expect(html).not.toContain('`')
  // The typography style would draw them with ::before and ::after.
  expect(html).toContain('prose-code:before:content-none')
  expect(html).toContain('prose-code:after:content-none')
})

it('loads a picture in the result through the agent server', () => {
  const html = show({
    result: 'Saved:\n\n![chart](/Users/me/out/chart.png)',
  })
  expect(html).toContain(`src="${rawFileUrl(BASE, '/Users/me/out/chart.png')}"`)
})

it('shows a card for a PDF named in the result', () => {
  const html = show({ result: 'The report is at /Users/me/out/report.pdf' })
  expect(html).toContain('report.pdf')
  expect(html).toContain('max-w-sm')
})

it('shows a waiting question together with what Roo told already', () => {
  questions = [
    {
      id: 'question-1',
      conversationId: 'chat-1',
      scheduledRunId: 'run-1',
      kind: 'question',
      question: 'Delete the note?',
      choices: [],
      createdAt: 1,
    },
  ]
  const html = show({
    status: 'running',
    completedAt: undefined,
    notices: [NOTICE],
  })
  questions = []
  expect(html).toContain('setup.exe')
  expect(html).toContain('Delete the note?')
})
